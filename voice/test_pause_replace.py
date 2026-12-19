"""A paused read is never resumed by a new reply and holds the queue back for 20 s at most."""
import io
import json
import os
import pathlib
import tempfile
import unittest
from unittest import mock

import player
import playqueue
import speak_response as sr
import store

FIRST = "The first agent explains the plan in some detail so it takes a while to read aloud. " * 3


class PausedReadTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = pathlib.Path(folder.name)
        for name, value in (("HERE", root), ("HISTORY", root / ".voice-history.json"),
                            ("STATE", root / ".voice-state"), ("STATE_LOCK", root / ".voice-state.lock"),
                            ("STOP_GENERATION", root / ".voice-stop"), ("PIDFILE", root / ".voice-play.pid"),
                            ("PAUSE", root / ".voice-pause")):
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
        # The first reply is being read by this process and the user paused it.
        self.old = player._Clip("orca", False, store.read_stop_generation(), {})
        store.set_paused(os.getpid())

    def reply(self, text, session, message):
        data = {"last_assistant_message": text, "lastUserInput": "A question", "orcaCapture": True,
                "source": "orca", "sessionID": session, "messageID": message, "cwd": "/Users/me/Work"}
        with mock.patch.object(sr.sys, "stdin", io.StringIO(json.dumps(data))):
            sr.hook_mode()

    def assert_old_read_ended(self):
        self.assertIsNone(store.paused_pid())
        self.assertFalse(self.old.live())
        out = mock.Mock()
        # The paused worker leaves its pause loop because it was stopped, not resumed.
        self.assertEqual(player._hold_while_paused(out, self.old, None), player._end_reason(self.old))
        self.assertIn("stopped", player._end_reason(self.old))

    def assert_new_read_started(self, text, count=1):
        self.assertEqual(self.spawn.call_count, count)
        call = self.spawn.call_args
        self.assertEqual(call.args[0], text.strip())
        self.assertEqual(call.kwargs["generation"], store.read_stop_generation())  # live, not queued behind the old read

    def assert_queued_behind_the_pause(self, text):
        self.assertEqual(self.spawn.call_count, 1)
        queue_id = self.spawn.call_args.kwargs["queue_id"]
        self.assertEqual([e["id"] for e in playqueue.waiting()], [queue_id])
        self.assertEqual(self.spawn.call_args.args[0], text.strip())
        # The paused read is not interrupted at once...
        self.assertEqual(store.paused_pid(), os.getpid())
        self.assertTrue(self.old.live())
        # ...but once paused for the grace period it is shelved, so the queue moves on.
        clock = [1000.0]
        with mock.patch.object(player.time, "monotonic", side_effect=lambda: clock[0]):
            out = mock.Mock()
            out.silence.side_effect = lambda _s: clock.__setitem__(0, clock[0] + 1.0)
            reason = player._hold_while_paused(out, self.old, None)
        self.assertIn("shelved", reason)
        self.assertGreaterEqual(out.silence.call_count, playqueue.PAUSE_GRACE - 1)
        self.assertIsNone(store.paused_pid())

    def test_reply_from_another_session_waits_then_the_paused_read_is_shelved(self):
        second = "Another agent finished and this reply must be heard soon. " * 2
        self.reply(second, "orca-session-b", "b:1")
        self.assert_queued_behind_the_pause(second)

    def test_second_reply_from_the_same_session_waits_too(self):
        second = "The same agent answered the follow up question with something new. " * 2
        self.reply(second, "orca-session-a", "a:2")
        self.assert_queued_behind_the_pause(second)

    def test_a_paused_read_with_nothing_waiting_stays_paused(self):
        clock = [1000.0]
        out = mock.Mock()
        polls = [0]

        def silence(_seconds):
            clock[0] += 5.0
            polls[0] += 1
            if polls[0] == 12:  # a minute later the user resumes
                store.set_paused(None)

        out.silence.side_effect = silence
        with mock.patch.object(player.time, "monotonic", side_effect=lambda: clock[0]):
            self.assertIsNone(player._hold_while_paused(out, self.old, None))
        self.assertTrue(self.old.live())

    def test_a_muted_or_duplicate_reply_leaves_the_paused_read_alone(self):
        store.update_state({"enabled": False})
        self.reply("A reply while readback is off should not touch the paused one. " * 2, "orca-session-b", "b:1")
        self.assertEqual(store.paused_pid(), os.getpid())
        self.assertTrue(self.old.live(store.load_state() | {"enabled": True}))
        self.spawn.assert_not_called()

    def test_stop_on_a_paused_read(self):
        player.stop_previous("panel Stop button")
        self.assert_old_read_ended()
        self.spawn.assert_not_called()

    def test_read_again_on_a_paused_read(self):
        store.record_history("Q", FIRST)
        entry = next(e["id"] for e in store.load_history() if e["role"] == "assistant")
        ok, _ = sr.speak_history_entry(entry, 2)
        self.assertTrue(ok)
        self.assert_old_read_ended()
        self.assertEqual(self.spawn.call_args.kwargs["entry"], entry)
        self.assertEqual(self.spawn.call_args.kwargs["generation"], store.read_stop_generation())


if __name__ == "__main__":
    unittest.main()
