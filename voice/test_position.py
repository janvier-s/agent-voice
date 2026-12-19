"""positionMs, sentenceMs, tempo, measuredAt, elapsedMs and durationMs from the PCM played."""
import os
import pathlib
import tempfile
import unittest
from unittest import mock

import engines
import player
import store

RATE = 1000  # samples per second: 2000 bytes are one second


class PositionTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = pathlib.Path(folder.name)
        for name, value in (("HERE", root), ("STATE", root / ".voice-state"), ("STATE_LOCK", root / ".voice-state.lock"),
                            ("STOP_GENERATION", root / ".voice-stop"), ("PIDFILE", root / ".voice-play.pid"),
                            ("PAUSE", root / ".voice-pause")):
            patcher = mock.patch.object(store, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def speech(self, seconds=(2.0, 1.0), finished=True):
        speech = engines.Speech()
        speech.sample_rate = RATE
        speech.lines = [f"Sentence number {i + 1}." for i in range(len(seconds))]
        for length in seconds:
            speech.put(b"\1\0" * int(length * RATE))  # no word timing: a Kokoro-like engine
        if finished:
            speech.finish()
        return speech

    def play(self, speech, on_write=None, on_silence=None, seek=None):
        output = mock.Mock(sample_rate=RATE)
        output.ahead.return_value = 0.3
        clock = [0.0]
        rows = []
        writes = [0]

        def write(_pcm):
            clock[0] += 0.1
            writes[0] += 1
            if on_write:
                on_write(writes[0])

        output.write.side_effect = write
        output.silence.side_effect = on_silence
        patches = [mock.patch.object(player, "_Output", return_value=output),
                   mock.patch.object(player, "_wait_for_exit"),
                   mock.patch.object(player.time, "monotonic", side_effect=lambda: clock[0]),
                   mock.patch.object(store, "write_status", side_effect=lambda kind, data: rows.append(dict(data)))]
        if seek:
            patches.append(mock.patch.object(player, "_take_seek", side_effect=lambda: seek(writes[0])))
        for patch in patches:
            patch.start()
        try:
            player._play("", "", mock.Mock(), speech, store.DEFAULT_RATE, {"preview": "x"})
        finally:
            for patch in reversed(patches):
                patch.stop()
        return [row for row in rows if row.get("phase") == "playing"]

    def test_fields_follow_the_pcm_heard_and_never_go_back_within_a_sentence(self):
        rows = self.play(self.speech())
        self.assertTrue(rows)
        for row in rows:
            for key in ("positionMs", "sentenceMs", "tempo", "measuredAt", "elapsedMs", "durationMs"):
                self.assertIn(key, row)
            self.assertEqual(row["tempo"], 1.0)
            self.assertEqual(row["durationMs"], 3000)
            self.assertLessEqual(row["positionMs"], row["sentenceMs"])
        first = [r for r in rows if r["sentence"] == 1]
        second = [r for r in rows if r["sentence"] == 2]
        self.assertEqual({r["sentenceMs"] for r in first}, {2000})
        self.assertEqual({r["sentenceMs"] for r in second}, {1000})
        for group in (first, second):
            positions = [r["positionMs"] for r in group]
            self.assertEqual(positions, sorted(positions))
        self.assertEqual(first[0]["positionMs"], 0)
        # 2 s written, 0.3 s still queued at the last write: at most 1.7 s heard, and the
        # 0.25 s throttle publishes within one interval of it.
        self.assertGreaterEqual(first[-1]["positionMs"], 1700 - 250)
        self.assertLessEqual(first[-1]["positionMs"], 1700)
        self.assertEqual(second[-1]["elapsedMs"], 2000 + second[-1]["positionMs"])
        # Throttled: a report per 0.25 s of writing at most (blocks are 0.1 s).
        self.assertLessEqual(len(first), 2 + 20 // 2)

    def test_position_freezes_while_paused(self):
        silences = [0]

        def pause_at(count):
            if count == 8:
                store.set_paused(os.getpid())

        def silence(_seconds):
            silences[0] += 1
            if silences[0] == 5:
                store.set_paused(None)

        rows = self.play(self.speech(), on_write=pause_at, on_silence=silence)
        paused = [r for r in rows if r.get("paused")]
        self.assertEqual(len(paused), 1)
        # Pausing is instant: of 8 blocks of 0.1 s written, the 0.3 s still queued is held
        # back (never heard), so the position freezes at what was actually heard.
        self.assertEqual(paused[0]["positionMs"], 500)
        self.assertEqual(paused[0]["elapsedMs"], 500)
        after = [r for r in rows if r["sentence"] == 1 and not r.get("paused")]
        index = rows.index(paused[0])
        self.assertTrue(all(r["positionMs"] >= 500 for r in rows[index + 1:] if r["sentence"] == 1))
        self.assertTrue(after)

    def test_position_restarts_after_a_seek(self):
        done = [False]

        def seek(writes):
            if writes == 25 and not done[0]:  # well into the second sentence
                done[0] = True
                return 1
            return None

        rows = self.play(self.speech(), seek=seek)
        sentences = [r["sentence"] for r in rows]
        back = next(i for i in range(1, len(sentences)) if sentences[i] < sentences[i - 1])
        self.assertEqual(rows[back]["sentence"], 1)
        self.assertEqual(rows[back]["positionMs"], 0)
        self.assertEqual(rows[back]["elapsedMs"], 0)
        self.assertEqual(rows[back]["sentenceMs"], 2000)

    def test_duration_is_absent_until_every_sentence_is_made(self):
        view = {"estimated": True}
        player._stamp(view, 0.5, 1.5, 2.0, 1.0, self.speech(finished=False))
        self.assertNotIn("durationMs", view)
        self.assertEqual((view["positionMs"], view["elapsedMs"], view["tempo"]), (500, 2500, 1.5))
        player._stamp(view, 0.2, 1.5, 2.0, 1.0, self.speech(finished=False))
        self.assertEqual(view["positionMs"], 500)  # never backwards within a sentence

    def test_absent_before_the_pcm_position_is_known(self):
        rows = []
        with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False, encoding="utf-8") as text:
            text.write("Hello there.")
        with mock.patch.object(player, "find_ffplay", return_value="ffplay"), \
                mock.patch.object(engines, "find_ffmpeg", return_value=""), \
                mock.patch.object(engines, "start", return_value=self.speech()), \
                mock.patch.object(player, "_play", return_value="finished"), \
                mock.patch.object(store, "playback_lock"), \
                mock.patch.object(store, "write_status", side_effect=lambda kind, data: rows.append(dict(data))):
            player.worker_mode(text.name, source="manual")
        self.assertEqual(rows[0]["phase"], "loading")
        self.assertFalse(any(k in rows[0] for k in ("positionMs", "elapsedMs", "durationMs", "measuredAt")))


if __name__ == "__main__":
    unittest.main()
