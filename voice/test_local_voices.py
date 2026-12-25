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
                local_voices, "ensure_kokoro", side_effect=RuntimeError), patch.object(
                local_voices, "ensure_neutts", side_effect=RuntimeError), patch.object(engines, "_edge") as edge:
            for voice in ["system:Missing", "kokoro:af_heart", "neutts:amelia"]:
                engines._produce(engines.Speech(), "secret", voice, "+0%", Mock(), "ffmpeg")
                self.assertEqual(store.read_status("setup")["phase"], "error")
            edge.assert_not_called()

    def test_neutts_catalogue_and_platform_gate(self):
        with patch.object(local_voices.sys, "platform", "darwin"), patch.object(
                local_voices.platform, "machine", return_value="arm64"), patch.object(
                local_voices, "system_voices", return_value=[]):
            voices = local_voices.catalogue()
        neutts = [v for v in voices if v["engine"] == "neutts"]
        self.assertEqual(len(neutts), 22)
        self.assertEqual(neutts[0], dict(id="neutts:amelia", label="Amelia", lang="en-US", engine="neutts"))
        self.assertIn("neutts:haruka", {v["id"] for v in neutts})
        with patch.object(local_voices.sys, "platform", "darwin"), patch.object(
                local_voices.platform, "machine", return_value="x86_64"), patch.object(
                local_voices, "system_voices", return_value=[]):
            self.assertFalse(local_voices.neutts_supported())
            self.assertEqual([v for v in local_voices.catalogue() if v["engine"] == "neutts"], [])

    def test_neutts_checksum_mismatch_rejected(self):
        import hashlib
        root = store.HERE / "neutts"
        python = root / ("venv/Scripts/python.exe" if os.name == "nt" else "venv/bin/python")
        python.parent.mkdir(parents=True)
        python.touch()
        (root / local_voices.NEUTTS_PACKAGE).touch()
        good_sum = hashlib.sha256(b"expected").hexdigest()
        sha_text = f"{good_sum}  neutts-backbone-q8_0.gguf\n".encode()

        def fake_fetch(url, target, progress=None):
            if target.name == "SHA256SUMS":
                target.write_bytes(sha_text)
            else:
                target.write_bytes(b"corrupt")

        with patch.object(local_voices, "neutts_supported", return_value=True), patch.object(
                local_voices, "_neutts_wants_coreml", return_value=False), patch.object(
                engines, "_fetch", side_effect=fake_fetch):
            with self.assertRaisesRegex(RuntimeError, "Checksum"):
                local_voices.ensure_neutts("neutts:amelia")
        self.assertEqual(store.read_status("setup")["phase"], "error")
        self.assertFalse((root / "model" / "neutts-backbone-q8_0.gguf").exists())

    def test_neutts_synth_helpers_split_and_align(self):
        import importlib
        import sys
        import types
        # Test _split_long and _word_starts without requiring the neutts wheel in the host Python.
        fake_np = types.SimpleNamespace()
        fake_neutts = types.SimpleNamespace(NeuTTSMini=object)
        with patch.dict(sys.modules, {"numpy": fake_np, "neutts": fake_neutts}):
            mod = importlib.import_module("neutts_synth")
            importlib.reload(mod)
        long_text = ", ".join(["This is a fairly long clause with several words"] * 8) + "."
        pieces = mod._split_long(long_text, "en")
        self.assertGreater(len(pieces), 1)
        self.assertTrue(all(len(p) <= mod.MAX_CHARS for p in pieces))
        word = lambda text, start: types.SimpleNamespace(text=text, start=start, end=start + 0.2)
        starts = mod._word_starts("All 42 tests pass.", [
            word("All", 0.0), word("forty", 0.2), word("two", 0.4), word("tests", 0.6), word("pass", 0.9)
        ])
        self.assertEqual(starts, [0.0, 0.2, 0.6, 0.9])
        # Acronyms split into letters ("Neu", "T", "T", "S") stay on the acronym and don't skip ahead.
        fr_starts = mod._word_starts("NeuTTS fonctionne localement sans compte.", [
            word("Neu", 0.0), word("T", 0.2), word("T", 0.32), word("S", 0.58),
            word("fonctionne", 0.78), word("localement", 1.24), word("sans", 1.74), word("compte.", 2.1),
        ])
        self.assertEqual(fr_starts, [0.0, 0.78, 1.24, 1.74, 2.1])
        # Non-Latin pinyin/kana falls back cleanly to proportional spread with exact word count.
        cjk_starts = mod._word_starts("你好 世界", [word("ni3", 0.0), word("hao3", 0.2), word("shi4", 0.5), word("jie4", 0.7)])
        self.assertEqual(len(cjk_starts), 2)
        self.assertEqual(cjk_starts[0], 0.0)
        self.assertGreater(cjk_starts[1], 0.0)

    def test_neutts_samples_language(self):
        import samples
        self.assertEqual(samples.language("neutts:camille"), "fr")
        self.assertEqual(samples.language("neutts:haruka"), "ja")
        self.assertTrue(samples.test_line("neutts:camille").startswith("Ceci est un test"))

    def test_neutts_warm_setting_and_fallback(self):
        clip = Mock(live=Mock(return_value=True))
        cmd = ["py", "neutts_synth.py", "/m", "amelia", "en"]
        with patch.object(local_voices, "ensure_neutts", return_value=cmd), \
                patch.object(engines, "_neutts_warm", return_value=True) as warm, \
                patch.object(engines, "_framed", return_value=True) as framed:
            # Default off: never touches warm daemon.
            self.assertTrue(engines._neutts(engines.Speech(), "Hello.", "neutts:amelia", clip))
            warm.assert_not_called()
            framed.assert_called_once()
            # Opted in: uses warm daemon.
            store.update_state({"keep_neutts_warm": True})
            framed.reset_mock()
            self.assertTrue(engines._neutts(engines.Speech(), "Hello.", "neutts:amelia", clip))
            warm.assert_called_once()
            framed.assert_not_called()
            # Warm daemon failure before audio falls back cleanly to one-shot _framed.
            warm.side_effect = RuntimeError("socket closed")
            self.assertTrue(engines._neutts(engines.Speech(), "Hello.", "neutts:amelia", clip))
            framed.assert_called_once()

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

        def bad_fetch(url, target, on_progress=None):
            if url.endswith("/voices.json"):
                target.write_bytes(index_bytes)
            elif url.endswith(".onnx.json"):
                target.write_bytes(cfg_bytes)
            else:
                target.write_bytes(b"corrupt-onnx-bytes")

        with patch.object(engines, "PIPER_VOICES_INDEX_SHA256", index_sha), \
                patch.object(engines, "_fetch", side_effect=bad_fetch):
            with self.assertRaisesRegex(RuntimeError, "Checksum mismatch"):
                engines._download_voice(name)
        self.assertFalse(engines.piper_model(name).exists())

        def good_fetch(url, target, on_progress=None):
            if url.endswith("/voices.json"):
                target.write_bytes(index_bytes)
            elif url.endswith(".onnx.json"):
                target.write_bytes(cfg_bytes)
            else:
                target.write_bytes(onnx_bytes)

        with patch.object(engines, "PIPER_VOICES_INDEX_SHA256", index_sha), \
                patch.object(engines, "_fetch", side_effect=good_fetch):
            engines._download_voice(name)
        self.assertTrue(engines._voice_ready(name))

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
