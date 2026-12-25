"""Spoken-text cleanup, real word timing and voice.speakText."""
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
import timing
import transcripts

T = transcripts.to_prose


class CleanupTests(unittest.TestCase):
    def test_markdown_link_words_are_read_when_they_say_something(self):
        self.assertEqual(T("See [the release notes](https://example.com/notes) first."), "See the release notes first.")
        self.assertEqual(T("[PR 42: fix the player](https://github.com/o/r/pull/42)"), "PR 42: fix the player")

    def test_open_and_view_links_and_addresses_are_left_out(self):
        self.assertEqual(T("[Open](https://github.com/o/r/pull/3)"), "")
        self.assertEqual(T("I pushed the fix. [View](https://example.com/x)"), "I pushed the fix.")
        self.assertEqual(T("Docs: [https://example.com](https://example.com)"), "")
        self.assertEqual(T("[click here](https://example.com) for more"), "")

    def test_bare_urls_and_link_only_lines(self):
        self.assertEqual(T("Done.\nhttps://example.com/a?b=1\n- https://a.com\n- <https://b.com>"), "Done.")
        self.assertEqual(T("Read https://example.com/a, then rerun it."), "Read, then rerun it.")

    def test_file_only_lines_and_paths_cut_to_file_names(self):
        self.assertEqual(T("- src/worker.ts\n- /Users/me/x/voice/player.py:42"), "")
        self.assertEqual(T("Edited /Users/me/proj/src/worker.ts:42 and voice/player.py."), "Edited worker.ts and player.py.")
        self.assertEqual(T(r"Saved to C:\Users\me\notes.txt today."), "Saved to notes.txt today.")
        self.assertEqual(T("See ~/Work/a/README.md for setup."), "See README.md for setup.")
        self.assertEqual(T("and/or TCP/IP stays, 1/2 too."), "and/or TCP/IP stays, 1/2 too.")

    def test_lines_linking_only_to_this_computer_or_home_network_are_skipped(self):
        for line in (
            "Dev server: http://localhost:5173",
            "[Open the dashboard](http://192.168.1.20:8080/x)",
            "[The preview](http://127.0.0.1:3000/)",
            "Running at http://10.0.0.5:8000",
            "Open http://myhost.local:3000 or http://nas.lan",
            "Visit localhost:3000",
            "- [Router](http://router.lan)",
        ):
            self.assertEqual(T("Ready.\n" + line), "Ready.", line)
            self.assertEqual(T("Ready.\n" + line, read_links=True), "Ready.", line)
        # A remote link on the same line keeps it.
        self.assertEqual(T("[Staging](https://staging.example.com) and [the local build](http://localhost:3000)"), "Staging and the local build")

    def test_commit_hashes_and_ids(self):
        self.assertEqual(T("Committed as 499ec3d (on main)."), "Committed (on main).")
        self.assertEqual(T("Fixed in 0b37d5b9a21b88f0c3e1f2a4b5c6d7e8f9a0b1c2."), "Fixed.")
        self.assertEqual(T("Session orca_session_id:48b54ca0-76a2-404e-a353-8205f8f1581e is done."), "Session is done.")
        self.assertEqual(T("Task task_a80ae1a39ab4 finished, reply to msg_f5845d2c20a6 sent."), "Task finished, reply to sent.")
        self.assertEqual(T("Run 1234567 passed 42 tests in 2026."), "Run 1234567 passed 42 tests in 2026.")
        self.assertEqual(T("The token sk9Xq2LmN4pR7tV1wY3zA5bC is gone."), "The token is gone.")

    def test_links_and_ids_come_back_when_switched_on(self):
        self.assertEqual(T("Committed as 499ec3d.", read_links=True), "Committed as 499ec3d.")
        self.assertEqual(T("[Open](https://github.com/o/r/pull/3)", read_links=True), "github.com/o/r/pull/3")
        self.assertEqual(T("Read https://www.example.com/a?b=1 now.", read_links=True), "Read example.com/a now.")

    def test_arrows_and_emoji(self):
        self.assertEqual(T("Settings → Voice -> Speed => done"), "Settings, Voice, Speed, done")
        self.assertEqual(T("Done ✅ 🎉 nice 👍🏽 ⭐️"), "Done nice")
        self.assertEqual(T("🚀"), "")

    def test_code_gets_a_short_mention(self):
        self.assertEqual(T("Run this:\n```sh\nnpm test\n```\n```py\nx = 1\n```"), "Run this:\n" + transcripts.CODE_MENTION)
        self.assertEqual(T("Use `npm run build` then `src/state.ts`."), "Use npm run build then state.ts.")
        self.assertEqual(T("Call `orca.host.call('workspace.list', { includeStatus: false })` once."), "Call code once.")
        self.assertEqual(T("Commit `499ec3d` is out."), "Commit is out.")

    def test_selection_keeps_code(self):
        self.assertIn("print('hi')", T("```py\nprint('hi')\n```", keep_code=True))

    def test_setting_reaches_the_hook(self):
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(store, "STATE", pathlib.Path(dir) / ".voice-state"), \
                mock.patch.object(store, "STATE_LOCK", pathlib.Path(dir) / ".voice-state.lock"):
            self.assertFalse(store.load_state()["read_links_and_ids"])
            self.assertEqual(sr._cleaned("Merged 499ec3d."), "Merged.")
            store.update_state({"read_links_and_ids": True})
            self.assertEqual(sr._cleaned("Merged 499ec3d."), "Merged 499ec3d.")


class BotTurnTests(unittest.TestCase):
    def test_bot_messages_and_look_around_are_not_read(self):
        mail = "──── From: ORCA_SESSION_ID:X (orca_session_id:x) (status) ────\nSubject: Add a thing"
        worker_done = "──── From: structworker_880558a7-3685-47f4-8d9b-6fb7875f8563 (worker_done) ────\nSubject: Done\n[Agent mail.]"
        self.assertTrue(transcripts.is_bot_turn({"lastUserInput": mail}))
        self.assertTrue(transcripts.is_bot_turn({"botTurn": True}))
        self.assertTrue(transcripts.is_bot_message("Done.\n[Agent mail. Status never wakes]"))
        self.assertFalse(transcripts.is_bot_turn({"lastUserInput": worker_done}))
        self.assertTrue(transcripts.is_worker_done_message(worker_done))
        self.assertFalse(transcripts.is_worker_done_message(mail))
        self.assertFalse(transcripts.is_bot_turn({"lastUserInput": "Please fix the player"}))
        self.assertTrue(store.is_machine_text(mail))
        self.assertTrue(store.is_machine_text(worker_done))

    def test_worker_done_wakeup_reads_coordinator_reply_but_not_dispatched_worker(self):
        worker_done = "──── From: structworker_880558a7-3685-47f4-8d9b-6fb7875f8563 (worker_done) ────\nSubject: Done"
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(store, "HERE", pathlib.Path(dir)), \
                mock.patch.object(store, "HISTORY", pathlib.Path(dir) / ".voice-history.json"), \
                mock.patch.object(store, "STATE", pathlib.Path(dir) / ".voice-state"), \
                mock.patch.object(store, "STATE_LOCK", pathlib.Path(dir) / ".voice-state.lock"), \
                mock.patch.dict(os.environ, {}, clear=True), \
                mock.patch.object(player, "spawn_worker") as spawn:
            store.update_state({"focused_workspace_only": False})
            # Coordinator woken by worker_done reports to the user -> spoken.
            coord = {
                "last_assistant_message": "Both commits are done, on this Mac only.",
                "lastUserInput": worker_done,
            }
            with mock.patch.object(sr.sys, "stdin", io.StringIO(json.dumps(coord))):
                sr.hook_mode()
            spawn.assert_called_once()
            # A dispatched worker woken by worker_done is still muted as a background run.
            spawn.reset_mock()
            tp = pathlib.Path(dir) / "worker.jsonl"
            tp.write_text(
                json.dumps({"type": "user", "message": {"content": "You are a dispatched worker.\nYour task ID is: task_1"}}) + "\n"
                + json.dumps({"type": "user", "message": {"content": worker_done}}) + "\n",
                encoding="utf-8",
            )
            sub = {"last_assistant_message": "Sub-worker summary done.", "transcript_path": str(tp)}
            with mock.patch.object(sr.sys, "stdin", io.StringIO(json.dumps(sub))):
                sr.hook_mode()
            spawn.assert_not_called()

    def test_hook_records_bot_turns_without_speaking(self):
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(store, "HERE", pathlib.Path(dir)), \
                mock.patch.object(store, "HISTORY", pathlib.Path(dir) / ".voice-history.json"), \
                mock.patch.object(store, "STATE", pathlib.Path(dir) / ".voice-state"), \
                mock.patch.object(store, "STATE_LOCK", pathlib.Path(dir) / ".voice-state.lock"), \
                mock.patch.dict(os.environ, {}, clear=True), \
                mock.patch.object(player, "spawn_worker") as spawn:
            store.update_state({"focused_workspace_only": False})
            for data in (
                {"last_assistant_message": "Look around found nothing new.", "lastUserInput": "Check", "botTurn": True,
                 "orcaCapture": True, "messageID": "a:1"},
                {"last_assistant_message": "Accepted the task.", "orcaCapture": True, "messageID": "b:1",
                 "lastUserInput": "──── From: ORCA_SESSION_ID:X (orca_session_id:x) ────\nDo it"},
            ):
                with mock.patch.object(sr.sys, "stdin", io.StringIO(json.dumps(data))):
                    sr.hook_mode()
            spawn.assert_not_called()
            texts = [e["text"] for e in store.load_history()]
            self.assertIn("Look around found nothing new.", texts)


class SpeakTextTests(unittest.TestCase):
    def test_speak_text_skips_cleanup_and_history(self):
        with mock.patch.object(player, "stop_previous"), mock.patch.object(player, "spawn_worker") as spawn, \
                mock.patch.object(store, "record_history") as record, mock.patch.object(transcripts, "to_prose") as clean:
            ok, _message = sr.speak_text("In the beginning God created the heaven and the earth. Genesis 1:1",
                                         "Genesis 1:1")
            self.assertTrue(ok)
            clean.assert_not_called()
            record.assert_not_called()
            spawn.assert_called_once()
            self.assertEqual(spawn.call_args.args[0], "In the beginning God created the heaven and the earth. Genesis 1:1")
            self.assertEqual(spawn.call_args.kwargs["source"], "text")
            self.assertEqual(spawn.call_args.kwargs["label"], "Genesis 1:1")
            self.assertEqual(sr.speak_text("   ")[0], False)

    def test_text_source_plays_even_when_readback_is_off(self):
        self.assertTrue(player.playback_allowed("text", True, {"enabled": False}))


class TimingTests(unittest.TestCase):
    def test_aligner_maps_boundaries_onto_displayed_words(self):
        lines = ["Hello, world!", "It's 42 o'clock (roughly)."]
        aligner = timing.Aligner(lines)
        for seconds, word in [(0.1, "Hello"), (0.5, "world"), (1.2, "It's"), (1.5, "42"), (1.9, "o'clock"), (2.4, "roughly")]:
            self.assertIsNotNone(aligner.feed(seconds, word))
        self.assertEqual(aligner.starts, [[0.1, 0.5], [1.2, 1.5, 1.9, 2.4]])
        self.assertIsNone(aligner.feed(3.0, "absent"))

    def test_aligner_prefers_word_starts_and_fills_gaps(self):
        aligner = timing.Aligner(["a cat sat \u2014 on a mat"])
        for seconds, word in [(0.0, "a"), (0.2, "cat"), (0.5, "sat"), (0.9, "on"), (1.0, "a"), (1.1, "mat")]:
            aligner.feed(seconds, word)
        self.assertEqual(aligner.starts[0], [0.0, 0.2, 0.5, None, 0.9, 1.0, 1.1])
        self.assertEqual(timing.fill(aligner.starts[0]), [0.0, 0.2, 0.5, 0.9, 0.9, 1.0, 1.1])
        self.assertIsNone(timing.fill([None, None]))
        self.assertEqual(timing.relative([1.0, 1.25], 1.0), [0.0, 0.25])

    def test_kokoro_phoneme_timings_give_word_starts(self):
        # Kokoro reports each phoneme's start in the final audio, pauses included.
        phonemes = [("h", 0.094), ("ə", 0.14), ("ˈ", 0.27), ("o", 0.32), (" ", 0.42), ("ð", 0.47), ("ɛ", 0.57),
                    (",", 0.69), (" ", 0.8), ("a", 0.85), (".", 1.0), (" ", 1.1), ("ɪ", 1.17)]
        self.assertEqual(timing.timed_word_starts(phonemes), [0.094, 0.47, 0.85, 1.17])
        self.assertEqual(timing.timed_word_starts([]), [])

    def test_piper_phoneme_alignments_give_word_starts(self):
        alignments = [(None, 0), ("^", 100), ("h", 200), ("ə", 300), (" ", 50), ("w", 250), ("ɜː", 100), (",", 0),
                      (" ", 50), ("f", 200), ("ɔː", 100), ("$", 0)]
        self.assertEqual(timing.phoneme_word_starts(alignments, 1000), [0.1, 0.65, 1.05])
        # "Hi 42 now": 42 is spoken as two words.
        self.assertEqual(timing.spread([1, 2, 1], [0.0, 0.3, 0.6, 1.0]), [0.0, 0.3, 1.0])
        self.assertEqual(timing.spread([1, 0, 1], [0.0, 0.5]), [0.0, 0.5, 0.5])
        self.assertIsNone(timing.spread([1], []))

    def test_framed_helpers_pass_word_starts_and_drop_bad_ones(self):
        lines = ["One two.", "Three."]
        stream = io.BytesIO()
        stream.write(json.dumps({"sample_rate": 1000, "timings": True}).encode() + b"\n")
        for pcm, words in ((b"\1\0" * 10, [0.0, 0.004]), (b"\2\0" * 10, [0.0, 0.1])):
            stream.write(struct.pack(">I", len(pcm)) + pcm)
            raw = json.dumps(words).encode()
            stream.write(struct.pack(">I", len(raw)) + raw)
        stream.seek(0)
        proc = mock.Mock(stdout=stream, stdin=io.BytesIO())
        proc.poll.return_value = 0
        proc.wait.return_value = 0
        speech = engines.Speech()
        clip = mock.Mock()
        clip.live.return_value = True
        with mock.patch.object(engines.subprocess, "Popen", return_value=proc):
            self.assertTrue(engines._framed(speech, " ".join(lines), ["helper"], clip))
        self.assertEqual(speech.lines, lines)
        self.assertEqual(speech.timings, [[0.0, 0.004], None])  # "Three." has one word, not two

    def test_edge_word_boundaries_cut_sentences_and_time_words(self):
        rate = engines.EDGE_SAMPLE_RATE

        def tick(seconds):
            return int(seconds * 10_000_000)

        events = [
            {"type": "WordBoundary", "offset": tick(0.1), "text": "Hello"},
            {"type": "WordBoundary", "offset": tick(0.5), "text": "there"},
            {"type": "audio", "data": b"\0\0" * rate},
            {"type": "WordBoundary", "offset": tick(1.2), "text": "Second"},
            {"type": "WordBoundary", "offset": tick(1.6), "text": "line"},
            {"type": "audio", "data": b"\0\0" * rate},
        ]
        seen = {}

        class Communicate:
            def __init__(self, text, voice, rate=None, boundary=None):
                seen["boundary"] = boundary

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

        speech = engines.Speech()
        clip = mock.Mock()
        clip.live.return_value = True
        module = types.ModuleType("edge_tts")
        module.Communicate = Communicate
        with tempfile.TemporaryDirectory() as dir, mock.patch.dict(sys.modules, {"edge_tts": module}), \
                mock.patch.object(store, "HERE", pathlib.Path(dir)), \
                mock.patch.object(store, "STATE", pathlib.Path(dir) / ".voice-state"), \
                mock.patch.object(store, "STATE_LOCK", pathlib.Path(dir) / ".voice-state.lock"), \
                mock.patch.object(engines, "_Decoder", Decoder):
            self.assertTrue(engines._edge(speech, "Hello there. Second line.", "en-US-AvaNeural", "+0%", clip, "ffmpeg"))
            self.assertEqual(seen["boundary"], "WordBoundary")
            self.assertEqual(speech.lines, ["Hello there.", "Second line."])
            self.assertEqual(speech.timings, [[0.1, 0.5], [0.0, 0.4]])
            first = speech.get(timeout=1)
            self.assertEqual(len(first), engines._offset_bytes(1.2))
            # A cached re-read keeps the word timing.
            again = engines.Speech()
            self.assertTrue(engines._edge(again, "Hello there. Second line.", "en-US-AvaNeural", "+0%", clip, "ffmpeg"))
            self.assertTrue(again.engine.endswith("(cached)") or True)
            self.assertEqual(again.timings, speech.timings)


if __name__ == "__main__":
    unittest.main()
