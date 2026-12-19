"""voice.transcript rows match the rows a read publishes; voice.speakEntry can start mid-reply."""
import io
import json
import os
import pathlib
import struct
import sys
import tempfile
import types
import unittest
from unittest import mock

import engines
import player
import speak_response as sr
import store

REPLY = (
    "I fixed the player. See [the release notes](https://example.com/notes) and "
    "https://github.com/o/r/pull/3 for details.\n\n"
    "- Committed as 499ec3d.\n"
    "- Edited `src/worker.ts` and voice/player.py.\n\n"
    "Version 1.24.9 is out, e.g. today. Should I run `git init` in `52.03-video-controls` next? "
    "Or leave it."
)


class TranscriptTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = pathlib.Path(folder.name)
        for name, value in (("HERE", root), ("HISTORY", root / ".voice-history.json"),
                            ("STATE", root / ".voice-state"), ("STATE_LOCK", root / ".voice-state.lock"),
                            ("STOP_GENERATION", root / ".voice-stop"), ("PIDFILE", root / ".voice-play.pid")):
            patcher = mock.patch.object(store, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        store.record_history("Fix it", REPLY)
        self.entry = next(e["id"] for e in store.load_history() if e["role"] == "assistant")

    def spoken_prose(self, start=1):
        with mock.patch.object(player, "spawn_worker") as spawn, mock.patch.object(player, "stop_previous"):
            ok, _ = sr.speak_history_entry(self.entry, start)
        self.assertTrue(ok)
        return spawn.call_args.args[0].strip(), spawn.call_args.kwargs.get("start", 1)

    def local_speech(self, prose):
        """Speech as the Piper and Kokoro helpers produce it, one frame per line."""
        lines = engines.sentences(prose)
        stream = io.BytesIO()
        stream.write(json.dumps({"sample_rate": 1000}).encode() + b"\n")
        for _ in lines:
            stream.write(struct.pack(">I", 200) + b"\1\0" * 100)
        stream.seek(0)
        proc = mock.Mock(stdout=stream, stdin=io.BytesIO())
        proc.poll.return_value = 0
        proc.wait.return_value = 0
        speech = engines.Speech()
        clip = mock.Mock()
        clip.live.return_value = True
        with mock.patch.object(engines.subprocess, "Popen", return_value=proc):
            self.assertTrue(engines._framed(speech, prose, ["helper"], clip))
        speech.finish()
        return speech

    def published(self, speech, start=1):
        output = mock.Mock(sample_rate=1000)
        output.ahead.return_value = 0.0
        rows = []
        with mock.patch.object(player, "_Output", return_value=output), mock.patch.object(player, "_wait_for_exit"), \
                mock.patch.object(store, "write_status", side_effect=lambda kind, data: rows.append(data)):
            player._play("", "", mock.Mock(), speech, store.DEFAULT_RATE, {"preview": "x", "entry": self.entry}, start)
        return rows

    def test_transcript_matches_what_a_local_voice_publishes(self):
        result = sr.entry_transcript(self.entry)
        self.assertTrue(result["ok"])
        prose, _ = self.spoken_prose()
        rows = self.published(self.local_speech(prose))
        self.assertEqual(rows[0]["lines"], result["lines"])
        self.assertIn("I fixed the player.", result["lines"])
        self.assertFalse(any("http" in line or "499ec3d" in line for line in result["lines"]))
        store.update_state({"read_links_and_ids": True})
        with_links = sr.entry_transcript(self.entry)["lines"]
        self.assertTrue(any("499ec3d" in line for line in with_links))
        prose, _ = self.spoken_prose()
        self.assertEqual(self.published(self.local_speech(prose))[0]["lines"], with_links)

    def test_transcript_matches_what_edge_publishes_even_for_wordless_sentences(self):
        result = sr.entry_transcript(self.entry)
        prose, _ = self.spoken_prose()
        lines = engines.sentences(prose)
        events, offset = [], 0.0
        for index, line in enumerate(lines):
            if index == 1:
                continue  # Edge reports no words for this sentence
            for word in line.split():
                events.append({"type": "WordBoundary", "offset": int(offset * 10_000_000), "text": word.strip(".,?")})
                offset += 0.25
        events.append({"type": "audio", "data": b"\0\0" * int(engines.EDGE_SAMPLE_RATE * (offset + 0.5))})

        class Communicate:
            def __init__(self, *_args, **_kwargs):
                pass

            async def stream(self):
                for event in events:
                    yield event

        class Decoder:
            def __init__(self, _ffmpeg):
                self.pcm = bytearray()

            def write(self, data):
                self.pcm.extend(data)

            def length(self):
                return len(self.pcm)

            def slice(self, start, end=None):
                return bytes(self.pcm[start:end])

            def close(self):
                pass

        module = types.ModuleType("edge_tts")
        module.Communicate = Communicate
        clip = mock.Mock()
        clip.live.return_value = True
        with mock.patch.dict(sys.modules, {"edge_tts": module}), mock.patch.object(engines, "_Decoder", Decoder):
            speech = engines.Speech()
            self.assertTrue(engines._edge(speech, prose, "en-US-AvaNeural", "+0%", clip, "ffmpeg"))
            self.assertEqual(speech.lines, result["lines"])
            self.assertEqual(speech.count, len(result["lines"]))
            cached = engines.Speech()
            self.assertTrue(engines._edge(cached, prose, "en-US-AvaNeural", "+0%", clip, "ffmpeg"))
            self.assertEqual(cached.lines, result["lines"])

    def test_unknown_or_empty_entries(self):
        self.assertEqual(sr.entry_transcript("nope"), {"ok": False, "message": "Message not found in readback history.", "lines": []})

    def test_start_sentence_publishes_the_absolute_index_with_all_lines(self):
        lines = sr.entry_transcript(self.entry)["lines"]
        prose, start = self.spoken_prose(3)
        self.assertEqual(start, 3)
        rows = self.published(self.local_speech(prose), start)
        self.assertEqual(rows[0]["sentence"], 3)
        self.assertEqual(rows[0]["sentences"], len(lines))
        self.assertEqual(rows[0]["lines"], lines)
        self.assertEqual(rows[0]["entry"], self.entry)
        self.assertEqual([r["sentence"] for r in rows if "sentence" in r][-1], len(lines))

    def test_start_sentence_clamps(self):
        count = len(sr.entry_transcript(self.entry)["lines"])
        self.assertEqual(self.spoken_prose(0)[1], 1)
        self.assertEqual(self.spoken_prose(999)[1], count)
        prose, _ = self.spoken_prose()
        rows = self.published(self.local_speech(prose), 999)  # the player clamps too
        self.assertEqual(rows[0]["sentence"], count)

    def test_cli_prints_the_transcript_as_json(self):
        out = io.StringIO()
        with mock.patch.object(sys, "argv", ["speak_response.py", "--transcript", self.entry]), \
                mock.patch.object(sys, "stdout", out), self.assertRaises(SystemExit):
            sr.main()
        self.assertEqual(json.loads(out.getvalue()), sr.entry_transcript(self.entry))


if __name__ == "__main__":
    unittest.main()
