import io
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


def serve(body):
    """Answer every download with `body(url)`, through the real download code."""
    def urlopen(url, timeout=None):
        data = body(url)
        response = io.BytesIO(data)
        response.headers = {"Content-Length": str(len(data))}
        return response
    return patch.object(engines.urllib.request, "urlopen", side_effect=urlopen)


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
        with serve(lambda url: b"bad"):
            with self.assertRaisesRegex(RuntimeError, "Checksum"):
                local_voices.ensure_kokoro("kokoro:af_heart")
        self.assertEqual(store.read_status("setup")["phase"], "error")
        self.assertFalse((root / next(iter(local_voices.ASSETS))).exists())

    def test_local_failures_never_send_to_edge(self):
        with patch.object(local_voices, "system_voices", return_value=[]), patch.object(
                local_voices, "ensure_kokoro", side_effect=RuntimeError), patch.object(
                local_voices, "ensure_neutts", side_effect=RuntimeError), patch.object(engines, "_edge") as edge:
            for voice in ["system:Missing", "kokoro:af_heart", "neutts:amelia"]:
                engines._produce(engines.Speech(), "secret", voice, "+0%", Mock(), "ffmpeg")
                self.assertEqual(store.read_status("setup")["phase"], "error")
            edge.assert_not_called()

    def test_piper_download_pins_revision_and_verifies_checksums(self):
        import hashlib
        import json
        self.assertIn(engines.PIPER_VOICES_REVISION, engines.PIPER_VOICES_URL)
        self.assertNotIn("/main", engines.PIPER_VOICES_URL)
        name = "en_US-hfc_male-medium"
        cfg_bytes = b'{"sample_rate": 22050}'
        onnx_bytes = b"good-onnx-bytes"
        rel_cfg = engines._voice_relpath(name, ".onnx.json")
        rel_onnx = engines._voice_relpath(name, ".onnx")
        index_bytes = json.dumps({
            name: {
                "files": {
                    rel_cfg: {"size_bytes": len(cfg_bytes), "md5_digest": hashlib.md5(cfg_bytes).hexdigest()},
                    rel_onnx: {"size_bytes": len(onnx_bytes), "md5_digest": hashlib.md5(onnx_bytes).hexdigest()},
                }
            }
        }).encode()
        index_sha = hashlib.sha256(index_bytes).hexdigest()

        files = {"voices.json": index_bytes, ".onnx.json": cfg_bytes, ".onnx": b"corrupt-onnx-bytes"}

        def body(url):
            self.assertIn(engines.PIPER_VOICES_REVISION, url)
            return next(data for suffix, data in files.items() if url.endswith(suffix))

        with patch.object(engines, "PIPER_VOICES_INDEX_SHA256", index_sha), serve(body):
            with self.assertRaisesRegex(RuntimeError, "Checksum mismatch"):
                engines._download_voice(name)
            self.assertFalse(engines._voice_ready(name))
            self.assertEqual(list(engines.piper_model(name).parent.glob("*.part")), [])
            files[".onnx"] = onnx_bytes
            engines._download_voice(name)
        self.assertTrue(engines._voice_ready(name))

    def test_a_download_only_appears_once_it_is_checked(self):
        target = store.HERE / "model.bin"
        seen = []

        def valid(part):
            seen.append((part.name, target.exists()))
            return True

        with serve(lambda url: b"data"):
            engines._fetch("https://example.invalid/model.bin", target, valid=valid)
        self.assertEqual(seen, [("model.bin.part", False)])
        self.assertEqual(target.read_bytes(), b"data")

    def test_every_package_is_pinned(self):
        for package in (*engines.PIPER_PACKAGES, *local_voices.PACKAGES, local_voices.NEUTTS_PACKAGE):
            self.assertRegex(package, r"^[\w-]+(\[\w+\])?==\d+(\.\d+)+$")
        for digest in (*local_voices.ASSETS.values(), *local_voices.NEUTTS_ASSETS.values(), engines.PIPER_VOICES_INDEX_SHA256):
            self.assertRegex(digest, r"^[0-9a-f]{64}$")

    def test_an_automatic_reply_never_starts_a_setup(self):
        import workspace_voices
        voice = store.DEFAULT_VOICE
        self.assertFalse(store.DEFAULT_STATE["opencode_integration"])
        self.assertFalse(store.DEFAULT_STATE["keep_neutts_warm"])
        self.assertTrue(engines.needs_setup(voice))
        self.assertFalse(engines.needs_setup("en-US-AvaMultilingualNeural"))
        store.update_state({"focused_workspace_only": False})

        def read(source):
            clip = player._Clip(source, False, store.read_stop_generation(), {})
            with patch.object(engines, "start") as start, patch.object(player, "_play", return_value="finished"), \
                    patch.object(player, "_intro_audio"), patch.object(store, "PLAY_LOCK", store.HERE / "play.lock"), \
                    patch.object(workspace_voices, "voice_for", return_value=""):
                player._read_when_ready("Hello.", "", "", clip, source, "", "", "", "", 1, "", "")
            return start.called

        self.assertFalse(read("hook"))
        self.assertIn("Try this voice", store.read_status("setup")["message"])
        self.assertTrue(read("manual"))  # the user asked: this one may set the voice up
        store.write_status("setup", {"phase": "downloading", "voice": voice})
        self.assertTrue(read("hook"))  # waits for the setup the user started

    def test_edge_falls_back_automatically_only_to_a_voice_already_here(self):
        for source, reads in [("hook", False), ("manual", True)]:
            with patch.object(engines, "_edge", side_effect=RuntimeError("offline")), \
                    patch.object(engines, "_piper", return_value=True) as piper:
                engines._produce(engines.Speech(), "Hi.", "en-US-AvaMultilingualNeural", "+0%", Mock(source=source), "ffmpeg")
            self.assertEqual(piper.called, reads)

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
