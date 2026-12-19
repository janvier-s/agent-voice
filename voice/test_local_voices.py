import os
import pathlib
import tempfile
import unittest
from unittest.mock import Mock, patch

import engines
import local_voices
import player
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
