import io
import json
import pathlib
import tempfile
import threading
import time
import unittest
from unittest import mock

import speak_response as sr


class SpeakResponseTests(unittest.TestCase):
    def test_opencode_background_flag_is_honored(self):
        self.assertTrue(sr.is_background_run({"background": True}))
        self.assertFalse(sr.is_background_run({"background": False}))

    def test_message_identity_deduplicates_only_the_same_delivery(self):
        first = sr.response_hash("Same reply", "message-1")
        self.assertEqual(first, sr.response_hash("Same reply", "message-1"))
        self.assertNotEqual(first, sr.response_hash("Same reply", "message-2"))
        self.assertNotEqual(first, sr.response_hash("Different reply", "message-1"))

    def test_concurrent_duplicate_claim_has_one_winner(self):
        with tempfile.TemporaryDirectory() as dir:
            state_path = pathlib.Path(dir) / ".voice-state"
            lock_path = pathlib.Path(dir) / ".voice-state.lock"
            with mock.patch.object(sr, "STATE", state_path), \
                    mock.patch.object(sr, "STATE_LOCK", lock_path):
                sr.save_state(dict(sr.DEFAULT_STATE))
                original_load = sr.load_state

                def slow_load():
                    time.sleep(0.05)
                    return original_load()

                barrier = threading.Barrier(3)
                results = []
                errors = []

                def claim():
                    try:
                        barrier.wait(timeout=5)
                        results.append(sr.claim_response({
                            "source": "opencode",
                            "messageID": "same-message",
                        }, "Repeated reply"))
                    except Exception as exc:
                        errors.append(exc)

                with mock.patch.object(sr, "load_state", side_effect=slow_load):
                    threads = [threading.Thread(target=claim, daemon=True) for _ in range(2)]
                    for thread in threads:
                        thread.start()
                    barrier.wait(timeout=5)
                    for thread in threads:
                        thread.join(timeout=5)
                self.assertEqual(errors, [])
                self.assertTrue(all(not thread.is_alive() for thread in threads))
                self.assertEqual(sum(result is not None for result in results), 1)

    def test_concurrent_toggles_do_not_lose_an_update(self):
        with tempfile.TemporaryDirectory() as dir:
            state_path = pathlib.Path(dir) / ".voice-state"
            lock_path = pathlib.Path(dir) / ".voice-state.lock"
            with mock.patch.object(sr, "STATE", state_path), \
                    mock.patch.object(sr, "STATE_LOCK", lock_path):
                sr.save_state(dict(sr.DEFAULT_STATE, enabled=True))
                original_load = sr.load_state

                def slow_load():
                    time.sleep(0.05)
                    return original_load()

                barrier = threading.Barrier(3)
                errors = []

                def toggle():
                    try:
                        barrier.wait(timeout=5)
                        sr.toggle_state("enabled")
                    except Exception as exc:
                        errors.append(exc)

                with mock.patch.object(sr, "load_state", side_effect=slow_load):
                    threads = [threading.Thread(target=toggle, daemon=True) for _ in range(2)]
                    for thread in threads:
                        thread.start()
                    barrier.wait(timeout=5)
                    for thread in threads:
                        thread.join(timeout=5)
                self.assertEqual(errors, [])
                self.assertTrue(all(not thread.is_alive() for thread in threads))
                self.assertTrue(sr.load_state()["enabled"])

    def test_opencode_disable_flag_prevents_playback(self):
        payload = json.dumps({
            "source": "opencode",
            "last_assistant_message": "Do not speak",
            "messageID": "message-1",
        })
        state = dict(sr.DEFAULT_STATE, opencode_integration=False)
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(sr, "STATE", pathlib.Path(dir) / ".voice-state"), \
                mock.patch.object(sr, "STATE_LOCK", pathlib.Path(dir) / ".voice-state.lock"), \
                mock.patch.object(sr, "load_state", return_value=state), \
                mock.patch.object(sr, "spawn_worker") as spawn, \
                mock.patch.object(sr.sys, "stdin", new=io.StringIO(payload)):
            sr.hook_mode()
        spawn.assert_not_called()

    def test_worker_state_patch_preserves_latest_reply_hash(self):
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(sr, "STATE", pathlib.Path(dir) / ".voice-state"), \
                mock.patch.object(sr, "STATE_LOCK", pathlib.Path(dir) / ".voice-state.lock"):
            sr.save_state(dict(sr.DEFAULT_STATE, last_hash="keep-me"))
            payload = json.dumps({"enabled": False, "last_hash": "stale-hash"})
            with mock.patch.object(sr.sys, "stdin", new=io.StringIO(payload)):
                sr.write_state_mode()
            saved = sr.load_state()
            self.assertFalse(saved["enabled"])
            self.assertEqual(saved["last_hash"], "keep-me")

    def test_toggle_state_is_locked_and_persistent(self):
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(sr, "STATE", pathlib.Path(dir) / ".voice-state"), \
                mock.patch.object(sr, "STATE_LOCK", pathlib.Path(dir) / ".voice-state.lock"):
            sr.save_state(dict(sr.DEFAULT_STATE, enabled=True))
            toggled = sr.toggle_state("enabled")
            self.assertFalse(toggled["enabled"])
            self.assertFalse(sr.load_state()["enabled"])

    def test_markdown_is_reduced_to_speakable_prose(self):
        prose = sr.to_prose("# Result\n\nRead [the docs](https://example.com).\n```py\nhidden()\n```")
        self.assertEqual(prose, "Result\nRead the docs.")


if __name__ == "__main__":
    unittest.main()
