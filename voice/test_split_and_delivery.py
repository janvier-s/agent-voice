"""Sentence splitting after cleanup, and one reading per turn whichever path delivers it."""
import io
import json
import os
import pathlib
import tempfile
import unittest
from unittest import mock

import engines
import player
import speak_response as sr
import store
import transcripts


def spoken(markdown):
    return engines.sentences(transcripts.to_prose(markdown))


class SplitTests(unittest.TestCase):
    def test_folder_names_with_digits_survive_cleanup_and_splitting(self):
        reply = ("There's nothing to commit. `~/Work`'s `.gitignore` ignores everything (`/*`), and this project has "
                 "no git repo of its own. The edits are only saved on disk.\n\nShould I run `git init` in "
                 "`52.03-instagram-video-controls` and make an initial commit with the changes? Or do you want to "
                 "force-add it to the `~/Work` repo?")
        self.assertEqual(spoken(reply), [
            "There's nothing to commit.",
            "Work's .gitignore ignores everything, and this project has no git repo of its own.",
            "The edits are only saved on disk.",
            "Should I run git init in 52.03-instagram-video-controls and make an initial commit with the changes?",
            "Or do you want to force-add it to the Work repo?",
        ])

    def test_paths_and_dated_folders(self):
        self.assertEqual(
            spoken("Run it in `~/Work/00-09-system/02-scratch/2026-12-18-agent-voice-opencode/` and commit. Then push."),
            ["Run it in 2026-12-18-agent-voice-opencode and commit.", "Then push."])
        self.assertEqual(spoken("It lives in 52-agent-voice-0b37d5b and 52.03 now."),
                         ["It lives in 52-agent-voice-0b37d5b and 52.03 now."])

    def test_versions_and_abbreviations(self):
        self.assertEqual(spoken("Upgrade to 1.24.9 today. It fixes e.g. the cache, i.e. the slow start."),
                         ["Upgrade to 1.24.9 today.", "It fixes e.g. the cache, i.e. the slow start."])
        self.assertEqual(spoken("Dr. Smith and Mr. Jones agree, etc. and so on. Version 2. is out."),
                         ["Dr. Smith and Mr. Jones agree, etc. and so on.", "Version 2. is out."])
        self.assertEqual(spoken("Step 3. then step 4. Done."), ["Step 3. then step 4.", "Done."])
        self.assertEqual(spoken("A list:\n- first item\n- second item"), ["A list:", "first item", "second item"])

    def test_ids_still_go_but_names_with_digits_stay(self):
        self.assertEqual(transcripts.to_prose("Commit 499ec3d is on main."), "Commit is on main.")
        self.assertEqual(transcripts.to_prose("Key sk9Xq2LmN4pR7tV1wY3zA5bC leaked."), "Key leaked.")
        self.assertEqual(transcripts.to_prose("See 03-instagram-video-controls-v2 for it."),
                         "See 03-instagram-video-controls-v2 for it.")


LONG = (
    "I changed the player so it reads each sentence as soon as it is ready, and the panel now follows the "
    "word being heard. The tests pass and nothing else changed. " * 12
)  # well over a minute of speech


class DeliveryTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = pathlib.Path(folder.name)
        for name, value in (("HERE", root), ("HISTORY", root / ".voice-history.json"),
                            ("STATE", root / ".voice-state"), ("STATE_LOCK", root / ".voice-state.lock")):
            patcher = mock.patch.object(store, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        env = mock.patch.dict(os.environ, {}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        store.update_state({"focused_workspace_only": False})
        spawn = mock.patch.object(player, "spawn_worker")
        self.spawn = spawn.start()
        self.addCleanup(spawn.stop)
        self.clock = [1_000_000.0]
        clock = mock.patch.object(sr.time, "time", side_effect=lambda: self.clock[0])
        clock.start()
        self.addCleanup(clock.stop)

    def send(self, **data):
        with mock.patch.object(sr.sys, "stdin", io.StringIO(json.dumps(data))):
            sr.hook_mode()

    def hook(self, text, cwd="/Users/me/Work/00-09-system/02-scratch"):
        self.send(last_assistant_message=text, lastUserInput="Fix the player", cwd=cwd, session_id="claude-1")

    def orca(self, text, message="orca-1:5", cwd="/Users/me/Work"):
        self.send(last_assistant_message=text, lastUserInput="Fix the player", cwd=cwd, orcaCapture=True,
                  source="orca", sessionID="orca-1", messageID=message, workspaceId="w")

    def test_hook_then_poller_with_other_folder_reads_once(self):
        self.hook(LONG)
        self.clock[0] += 3
        self.orca(LONG)
        self.assertEqual(self.spawn.call_count, 1)

    def test_poller_then_hook_reads_once(self):
        self.orca(LONG)
        self.clock[0] += 2
        self.hook(LONG)
        self.assertEqual(self.spawn.call_count, 1)

    def test_chat_text_with_earlier_notes_and_other_markup_is_the_same_turn(self):
        self.hook(LONG)
        self.orca("Let me check the player first.\n\n**Done.** " + LONG.replace("panel", "**panel**"))
        self.assertEqual(self.spawn.call_count, 1)
        self.orca(LONG[:-40] + " and here the chat text was cut short", message="orca-1:6")
        self.assertEqual(self.spawn.call_count, 1)

    def test_second_delivery_after_a_long_reading_ended_is_skipped(self):
        self.hook(LONG)
        self.clock[0] += 150  # the reading took two and a half minutes
        self.orca(LONG)
        self.clock[0] += 300
        self.orca(LONG, message="orca-1:9")
        self.hook(LONG)
        self.assertEqual(self.spawn.call_count, 1)

    def test_worker_report_and_its_chat_text_are_not_both_read(self):
        store.update_state({"mute_background": False})

        def report(text, message):
            self.send(last_assistant_message=text, lastUserInput="Task", orcaCapture=True, background=True,
                      botTurn=True, messageID=message, cwd="/Users/me/Work")

        report("Worker summary for the coordinator: committed, tests pass. " * 4, "dispatch:1")
        self.hook("The worker's own closing chat message, which differs from its report. " * 4)
        self.assertEqual(self.spawn.call_count, 1)  # the report is a bot message; the chat text once
        same = "Committed the fix and the tests pass, nothing else is left to do here. " * 4
        report(same, "dispatch:2")
        self.hook(same)
        self.assertEqual(self.spawn.call_count, 1)  # the same text as the report is the same message

    def test_a_new_turn_is_still_read(self):
        self.hook(LONG)
        self.orca(LONG)
        self.hook("A different answer for the next question, about the panel layout and colours. " * 3)
        self.assertEqual(self.spawn.call_count, 2)

    def test_short_identical_replies_come_back_after_a_minute(self):
        self.hook("Done.")
        self.orca("Done.")
        self.assertEqual(self.spawn.call_count, 1)
        self.clock[0] += 61
        self.orca("Done.", message="orca-1:7")  # the next turn, answered the same way
        self.assertEqual(self.spawn.call_count, 2)

    def test_only_hashes_are_stored(self):
        self.hook(LONG)
        self.assertNotIn("player so it reads", store.STATE.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
