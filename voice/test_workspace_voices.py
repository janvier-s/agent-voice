"""A voice per workspace: who gets which voice, that it stays, and what is read when it is missing."""
import os
import unittest
from unittest import mock

import engines
import local_voices
import player
import speak_response as sr
import store
import test_queue
import workspace_voices as wv

MAIN = "piper:en_US-hfc_male-medium"
ROOTS = [{"id": f"id-{n}", "path": f"/w/{n}", "name": n} for n in ("one", "two", "three", "four")]
POOL = ["piper:f1", "piper:m1"]
ON = {"workspace_voices": True}


class WorkspaceVoiceTests(unittest.TestCase):
    def setUp(self):
        test_queue.QueueTests.setUp(self)
        store.update_state(dict(ON, voice=MAIN))

    def voices(self):
        return {os.path.basename(k): row["voice"] for k, row in wv.load()["workspaces"].items()}

    def test_the_first_workspace_keeps_the_main_voice_and_others_differ(self):
        wv.sync(ROOTS, POOL, ["/w/one/src", "/w/two", "/elsewhere"])
        self.assertEqual(self.voices(), {"one": "", "two": "piper:f1"})
        self.assertEqual(wv.voice_for(ON, "/w/three/deep"), "piper:m1")  # learned when first read
        self.assertEqual(wv.voice_for(ON, "/w/four"), "piper:f1")  # the least used comes round again
        self.assertEqual(wv.voice_for(ON, "/w/one"), "")
        self.assertEqual(wv.voice_for(ON, "", "id-three"), "piper:m1")
        self.assertEqual(wv.voice_for(ON, "/elsewhere"), "")
        self.assertEqual(wv.voice_for({"workspace_voices": False}, "/w/two"), "")

    def test_the_deepest_workspace_wins(self):
        wv.sync([*ROOTS, {"id": "in", "path": "/w/one/inner", "name": "inner"}], POOL, ["/w/one", "/w/one/inner/x"])
        self.assertEqual(self.voices(), {"one": "", "inner": "piper:f1"})

    def test_voices_stay_when_orca_or_the_pool_is_unknown_or_grows(self):
        wv.sync(ROOTS, POOL, ["/w/one", "/w/two", "/w/three"])
        before = self.voices()
        wv.sync(None, None)
        wv.sync([], None)
        wv.sync(ROOTS, ["piper:new", *POOL])
        self.assertEqual(self.voices(), before)

    def test_another_engine_picks_automatic_voices_again_but_not_chosen_ones(self):
        wv.sync(ROOTS, POOL, ["/w/one", "/w/two", "/w/three", "/w/four"])
        self.assertTrue(wv.choose("/w/three", "kokoro:af_heart"))
        wv.sync(ROOTS, ["en-US-AvaNeural"])
        self.assertEqual(self.voices(), {"one": "", "two": "en-US-AvaNeural", "three": "kokoro:af_heart", "four": "en-US-AvaNeural"})

    def test_choices(self):
        wv.sync(ROOTS, POOL, ["/w/one", "/w/two"])
        self.assertTrue(wv.choose("/w/two", "main"))
        self.assertEqual(wv.load()["workspaces"]["/w/two"], {"name": "two", "voice": "", "auto": False})
        self.assertTrue(wv.choose("/w/two", "auto"))
        self.assertEqual(wv.load()["workspaces"]["/w/two"], {"name": "two", "voice": "piper:f1", "auto": True})
        self.assertFalse(wv.choose("/w/nowhere", "main"))

    def test_a_closed_workspace_is_forgotten_unless_its_voice_was_chosen(self):
        wv.sync(ROOTS, POOL, ["/w/one", "/w/two", "/w/three"])
        wv.choose("/w/three", "piper:x")
        wv.sync(ROOTS[:1])
        self.assertEqual(self.voices(), {"one": "", "three": "piper:x"})
        self.assertEqual(wv.assigned(ON), [])  # not downloaded for a workspace that is gone

    def test_a_damaged_file_means_the_main_voice(self):
        wv.path().write_text('{"roots": 3, "workspaces": [1], "pool": "x"}', encoding="utf-8")
        self.assertEqual(wv.voice_for(ON, "/w/one"), "")

    def test_disabled_workspace_voices_fall_back_to_the_main_voice(self):
        wv.sync(ROOTS, POOL, ["/w/one", "/w/two"])
        store.update_state({"disabled_voices": ["piper:f1"]})
        state = store.load_state()
        state["workspace_voices"] = True
        self.assertEqual(wv.voice_for(state, "/w/two"), "")

    def read(self, source="orca", cwd="/w/two", available=True):
        """The voice and fallback the player starts with."""
        clip = player._Clip(source, False, store.read_stop_generation(), {"cwd": cwd})
        with mock.patch.object(engines, "start") as start, mock.patch.object(player, "_play", return_value="finished"), \
                mock.patch.object(player, "_intro_audio"), mock.patch.object(engines, "available", return_value=available), \
                mock.patch.object(engines, "needs_setup", return_value=False), \
                mock.patch.object(store, "PLAY_LOCK", store.HERE / ".voice-play.lock"):
            player._read_when_ready("Hello there.", "", "", clip, source, cwd, "", "", "", 1, "", "")
        return start.call_args.args[1], start.call_args.kwargs.get("fallback")

    def test_the_player_uses_it_for_replies_and_history_but_not_for_other_reads(self):
        wv.sync(ROOTS, POOL, ["/w/one", "/w/two"])
        self.assertEqual(self.read(), ("piper:f1", MAIN))
        self.assertEqual(self.read("manual"), ("piper:f1", MAIN))
        self.assertEqual(self.read("selection"), (MAIN, None))
        self.assertEqual(self.read(cwd="/w/one"), (MAIN, None))
        self.assertEqual(self.read(available=False), (MAIN, None))  # still to download
        store.update_state({"workspace_voices": False})
        self.assertEqual(self.read(), (MAIN, None))

    def test_history_reads_carry_their_folder(self):
        store.record_history("Do it", "It is done.", "orca", "s", "/w/two/src")
        self.assertTrue(sr.speak_last_history("assistant")[0])
        self.assertEqual(self.spawn.call_args.kwargs["cwd"], "/w/two/src")
        self.assertTrue(sr.speak_history_entry(store.load_history()[0]["id"])[0])
        self.assertEqual(self.spawn.call_args.kwargs["cwd"], "/w/two/src")
        sr.speak_manual("Copied text.", source="selection")
        self.assertEqual(self.spawn.call_args.kwargs["cwd"], "")

    def produce(self, voice, fallback):
        used = []

        def piper(speech, _text, name, rate, _clip):
            used.append((name, rate))
            if name != MAIN:
                raise RuntimeError("broken model")
            speech.sample_rate = 1000
            speech.put(b"\1\0" * 10)
            return True

        clip = mock.Mock()
        clip.live.return_value = clip.current.return_value = True
        speech = engines.Speech()
        with mock.patch.object(engines, "_piper", side_effect=piper), \
                mock.patch.object(engines, "_edge", side_effect=RuntimeError("offline")), \
                mock.patch.object(local_voices, "system_voices", return_value=[]):
            engines._produce(speech, "Hello.", voice, "+50%", clip, "ffmpeg", fallback)
        chunks = [speech.get(0), speech.get(0)] if speech.count else [speech.get(0)]
        self.assertIsNone(chunks[-1])
        self.assertTrue(speech._queue.empty())
        return used

    def test_a_voice_that_fails_gives_way_to_the_main_voice(self):
        self.assertEqual(self.produce("piper:f1", MAIN), [("piper:f1", "+50%"), (MAIN, "+50%")])
        self.assertEqual(self.produce("en-US-AvaNeural", MAIN), [(MAIN, "+50%")])
        self.assertEqual(self.produce("system:Gone", MAIN), [(MAIN, "+0%")])  # the player sets the speed
        self.assertEqual(self.produce("piper:f1", ""), [("piper:f1", "+50%")])

    def test_disabled_fallback_voices_are_never_synthesized(self):
        store.update_state({"disabled_voices": [MAIN]})
        self.assertEqual(self.produce("piper:f1", MAIN), [("piper:f1", "+50%")])
        self.assertEqual(self.produce("en-US-AvaNeural", ""), [])

    def test_what_is_available_without_a_download(self):
        self.assertFalse(engines.available("piper:f1"))
        self.assertFalse(engines.available("kokoro:af_heart"))
        with mock.patch.object(local_voices, "system_voices", return_value=[("Daniel", "Daniel", "en-GB")]):
            self.assertTrue(engines.available("system:Daniel"))
            self.assertFalse(engines.available("system:Gone"))

    def test_disabled_voices_are_not_available_and_invalid_piper_ids_are_refused(self):
        store.update_state({"disabled_voices": ["piper:en_US-hfc_male-medium"]})
        self.assertFalse(engines.available("piper:en_US-hfc_male-medium"))
        with self.assertRaisesRegex(ValueError, "not a Piper voice name"):
            engines.ensure_piper("../outside")
        with self.assertRaisesRegex(ValueError, "not a Piper voice name"):
            engines._voice_url("en_US-x-medium/../../y", ".onnx")

    def test_the_main_voice_reads_even_when_disabled(self):
        store.update_state({"disabled_voices": [MAIN]})
        self.assertEqual(self.produce(MAIN, ""), [(MAIN, "+50%")])
        with mock.patch.object(engines.threading, "Thread"):
            self.assertIsInstance(engines.start("Hello.", MAIN, "+0%", mock.Mock(), "ffmpeg"), engines.Speech)

    def test_downloads_of_workspace_voices_are_listed_and_kept(self):
        wv.sync(ROOTS, POOL, ["/w/one", "/w/two", "/w/three"])
        self.assertEqual(sr._missing_voices(), POOL)
        folder = engines.piper_dir() / "voices"
        folder.mkdir(parents=True)
        names = ["f1", "m1", "en_US-hfc_male-medium", "unused"]
        for name in names:
            (folder / f"{name}.onnx").write_bytes(b"")
            os.utime(folder / f"{name}.onnx", (0, 0))
        self.assertEqual(engines.prune_voices(keep="f1"), ["unused"])
        store.update_state({"workspace_voices": False})
        self.assertEqual(sorted(engines.prune_voices(keep="f1")), ["en_US-hfc_male-medium", "m1"])


if __name__ == "__main__":
    unittest.main()
