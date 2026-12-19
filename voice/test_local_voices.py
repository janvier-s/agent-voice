import os
import pathlib
import tempfile
import unittest
from unittest.mock import Mock, patch

import engines
import local_voices
import player
import timing
import store


class LocalVoiceTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = pathlib.Path(folder.name)
        files = patch.multiple(store, HERE=root, STATE=root / "state", STATE_LOCK=root / "lock",
                               PAUSE=root / "pause", PIDFILE=root / "pid")
        files.start()
        self.addCleanup(files.stop)

    def test_boundaries(self):
        self.assertEqual(engines.sentences('Dr. Lee paid 2.50. “Really?” Yes! 一。二！'),
                         ['Dr. Lee paid 2.50.', '“Really?”', 'Yes!', '一。', '二！'])

    def test_system_catalogue(self):
        with patch.object(local_voices.sys, "platform", "darwin"), patch.object(
                local_voices, "run", return_value=b"Samantha (US)   en_US # hello\n" * 2):
            voices = local_voices.catalogue()
        self.assertEqual(voices[0]["id"], "kokoro:af_heart")
        self.assertEqual([v for v in voices if v["engine"] == "system"],
                         [dict(id="system:Samantha (US)", label="Samantha (US)", lang="en-US", engine="system")])
        self.assertEqual(len(local_voices.VOICES), 49)
        self.assertEqual(set(local_voices.KOKORO_LANGUAGES), set(local_voices.KOKORO_ESPEAK))
        self.assertTrue(all(v[:2] in local_voices.KOKORO_ESPEAK for v in local_voices.VOICES))
        self.assertIn("kokoro:am_onyx", {v["id"] for v in voices})
        self.assertEqual(next(v for v in voices if v["id"] == "kokoro:zm_yunxi")["lang"], "zh-CN")
        self.assertNotIn("kokoro:jf_alpha", {v["id"] for v in voices})  # needs misaki[ja]

    def test_corrupt_download_rejected(self):
        root = store.HERE / "kokoro"
        python = root / ("venv/Scripts/python.exe" if os.name == "nt" else "venv/bin/python")
        python.parent.mkdir(parents=True)
        python.touch()
        (root / local_voices.PACKAGE).touch()
        with patch.object(engines, "_fetch", side_effect=lambda url, target, progress: target.write_bytes(b"bad")):
            with self.assertRaisesRegex(RuntimeError, "Checksum"):
                local_voices.ensure_kokoro("kokoro:af_heart")
        self.assertEqual(store.read_status("setup")["phase"], "error")
        self.assertFalse((root / next(iter(local_voices.ASSETS))).exists())

    def test_local_failures_never_send_to_edge(self):
        with patch.object(local_voices, "system_voices", return_value=[]), patch.object(
                local_voices, "ensure_kokoro", side_effect=RuntimeError), patch.object(engines, "_edge") as edge:
            for voice in ["system:Missing", "kokoro:af_heart"]:
                engines._produce(engines.Speech(), "secret", voice, "+0%", Mock(), "ffmpeg")
                self.assertEqual(store.read_status("setup")["phase"], "error")
            edge.assert_not_called()

    def test_paused_jump_then_relative_seek_and_private_playback(self):
        speech = engines.Speech()
        speech.sample_rate = 24000
        speech.lines = ["One.", "Two.", "Three."]
        for data in [b"11", b"22", b"33"]:
            speech.put(data)
        speech.finish()
        store.set_paused(os.getpid())
        seen = []
        output = Mock(sample_rate=24000)

        def silence(seconds):
            status = store.read_status("playback")
            if not status.get("paused"):
                return
            seen.append(status["sentence"])
            self.assertEqual(status["lines"], speech.lines)
            if seen == [1]:
                self.assertFalse(player.jump(os.getpid() + 1, 2))
                self.assertFalse(player.jump(os.getpid(), 4))
                self.assertTrue(player.jump(os.getpid(), 3))
            elif seen == [1, 3]:
                self.assertTrue(player.seek(-1))
            else:
                store.update_state({"record_history": False})
                self.assertNotIn("lines", store.read_status("playback"))
                player.resume()

        output.silence.side_effect = silence
        with patch.object(player, "_Output", return_value=output), patch.object(player, "_wait_for_exit"):
            player._play("", "", Mock(), speech, store.DEFAULT_RATE, {"preview": "One."})
        self.assertEqual(seen, [1, 3, 2])
        self.assertEqual([c.args[0] for c in output.write.call_args_list], [b"22", b"33"])
        self.assertNotIn("lines", store.read_status("playback"))
        self.assertNotIn("preview", store.read_status("playback"))

    def test_private_transfer_uses_stdin(self):
        store.update_state({"record_history": False})
        with patch.object(player.subprocess, "Popen") as spawn, patch.object(player.tempfile, "NamedTemporaryFile") as file:
            player.spawn_worker("secret")
            spawn.return_value.stdin.write.assert_called_once_with(b"secret")
            file.assert_not_called()

    def test_windows_and_linux_discovery(self):
        with patch.object(local_voices.sys, "platform", "win32"), patch.object(
                local_voices.os, "name", "nt"), patch.object(local_voices, "powershell", return_value=b"en-US|Zira\n"):
            self.assertEqual(list(local_voices.system_voices()), [("Zira", "Zira", "en-US")])
        with patch.object(local_voices.sys, "platform", "linux"), patch.object(
                local_voices.os, "name", "posix"), patch.object(local_voices, "espeak", return_value="espeak-ng"), patch.object(
                local_voices, "run", return_value=b"header\n 5 en-us M English_US gmw/en-US\n"):
            self.assertEqual(list(local_voices.system_voices()), [("gmw/en-US", "English US", "en-US")])

    def test_capture_is_private_and_deduplicates_interleaved_hooks(self):
        import io
        import json
        import speak_response as sr

        def send(**data):
            with patch.object(sr.sys, "stdin", io.StringIO(json.dumps(data))):
                sr.hook_mode()

        with patch.object(store, "HISTORY", store.HERE / "history"), patch.object(player, "spawn_worker") as spawn:
            store.update_state({"focused_workspace_only": False})
            with patch.dict(os.environ, {}, clear=True):
                send(last_assistant_message="First reply", lastUserInput="First prompt")
                send(last_assistant_message="Second reply", lastUserInput="Worker task", background=True,
                     orcaCapture=True, messageID="worker:2")
                send(last_assistant_message="First reply", lastUserInput="First prompt",
                     orcaCapture=True, messageID="main:1")
                send(last_assistant_message="Second reply", lastUserInput="Worker task")
                self.assertEqual(spawn.call_count, 1)
                self.assertEqual([e["text"] for e in store.load_history()],
                                 ["First prompt", "First reply", "Worker task", "Second reply"])
                store.update_state({"record_history": False, "focused_workspace_only": True})
                send(last_assistant_message="Private reply", lastUserInput="Private prompt",
                     workspaceId="other", orcaCapture=True, messageID="main:2")
                self.assertEqual(spawn.call_count, 1)
                self.assertNotIn("Private", store.HISTORY.read_text() + store.STATE.read_text())

    def test_heard_position_tracks_speed_and_output_lead(self):
        # 1000 Hz: 2000 bytes per second. Half a second still queued is not heard yet.
        self.assertEqual(player._heard_seconds(0, 1000, 1, 0.5, 1000), 0.0)
        self.assertAlmostEqual(player._heard_seconds(2000, 3000, 2, 0.5, 1000), 3.0)
        self.assertAlmostEqual(player._heard_seconds(0, 10000, 1, 0, 1000), 5.0)
        starts = [0.0, 0.4, 0.9, 1.5]
        self.assertEqual(timing.word_at(starts, 0.0), 0)
        self.assertEqual(timing.word_at(starts, 0.95), 2)
        self.assertEqual(timing.word_at(starts, 9), 3)
        self.assertIsNone(timing.word_at(None, 1.0))

    def _timed_play(self, speech, preview):
        output = Mock(sample_rate=1000)
        output.ahead.return_value = 0.3
        clock = [0.0]
        updates = []
        output.write.side_effect = lambda _: clock.__setitem__(0, clock[0] + 0.1)
        with patch.object(player, "_Output", return_value=output), patch.object(player, "_wait_for_exit"), \
                patch.object(player.time, "monotonic", side_effect=lambda: clock[0]), \
                patch.object(store, "write_status", side_effect=lambda kind, data: updates.append(data)):
            player._play("", "", Mock(), speech, store.DEFAULT_RATE, {"preview": preview})
        return updates

    def test_untimed_engines_publish_no_word_index(self):
        speech = engines.Speech()
        speech.sample_rate = 1000
        speech.lines = ["Kokoro gives no word timing."]
        speech.put(b"12" * 2000)
        speech.finish()
        updates = self._timed_play(speech, "Kokoro")
        self.assertTrue(updates)
        self.assertFalse(any("wordIndex" in row for row in updates))

    def test_timed_word_updates_are_throttled_and_transcript_only(self):
        for private in [False, True]:
            speech = engines.Speech()
            speech.sample_rate = 1000
            speech.lines = [" ".join(["word"] * 20)]
            # Real starts, uneven on purpose: the first ten words are fast, the rest slow.
            starts = [i * 0.05 for i in range(10)] + [0.5 + i * 0.15 for i in range(10)]
            speech.put(b"12" * 2000, starts)
            speech.finish()
            updates = self._timed_play(speech, "" if private else "word")
            indices = [row["wordIndex"] for row in updates if "wordIndex" in row]
            if private:
                self.assertEqual(indices, [])
            else:
                self.assertEqual(indices[0], 0)
                # 2 s of audio, 0.3 s still queued at the last write: 1.7 s heard is word 18.
                self.assertEqual(indices[-1], 18)
                self.assertEqual(indices, sorted(indices))
                self.assertLessEqual(len(indices), 21)
                self.assertTrue(all("lines" in row for row in updates))
