"""Quiet mode for calls: stops the read, holds automatic replies, never plays them by itself."""
import os
import time
import unittest
from unittest import mock

import player
import playqueue
import speak_response as sr
import store
import test_queue
from test_queue import LIVE


class QuietTests(unittest.TestCase):
    setUp = test_queue.QueueTests.setUp
    text = test_queue.QueueTests.text
    reply = test_queue.QueueTests.reply

    def test_starting_quiet_ends_the_read_and_holds_the_waiting_replies(self):
        playing = self.reply(self.text(0), "a", "a:0")
        self.assertEqual(playqueue.claim(playing, LIVE[0]), "go")
        waiting = self.reply(self.text(1), "b", "b:1")
        clip = player._Clip("orca", False, store.read_stop_generation(), {})
        self.assertRegex(player.set_quiet("30"), r"^Quiet until \d\d:\d\d\.$")
        self.assertFalse(clip.current())
        playqueue.finish(playing)
        self.assertEqual([(e["id"], e["held"]) for e in playqueue.waiting()], [(waiting, True)])
        self.assertEqual(playqueue.claim(waiting, LIVE[1]), "parked")
        left = store.load_state()["quiet_until"] / 1000 - time.time()
        self.assertAlmostEqual(left, 30 * 60, delta=5)

    def test_a_manual_read_stops_too_even_before_it_started_or_while_paused(self):
        self.assertTrue(sr.speak_manual("Read this one now."))
        player.set_quiet("60")
        self.assertEqual(playqueue.entries(), [])
        self.assertTrue(sr.speak_manual("Read this one now."))
        manual = playqueue.waiting()[0]["id"]
        self.assertEqual(playqueue.claim(manual, os.getpid()), "go")
        store.set_paused(os.getpid())
        player.set_quiet("on")
        self.assertIsNone(store.paused_pid())
        self.assertEqual(store.skipped_pid(), os.getpid())

    def test_a_picked_reply_that_has_not_started_is_held_again(self):
        entry = self.reply(self.text(1), "a", "a:1")
        playqueue.play(entry)
        player.set_quiet("on")
        self.assertEqual(playqueue.claim(entry, LIVE[0]), "parked")

    def test_replies_during_quiet_are_saved_held_and_never_play_by_themselves(self):
        player.set_quiet("30")
        first = self.reply(self.text(1), "a", "a:1")
        second = self.reply(self.text(2), "b", "b:1")
        self.assertEqual(sum(e["role"] == "assistant" for e in store.load_history()), 2)
        self.assertTrue(all(e["held"] for e in playqueue.waiting()))
        self.assertEqual(playqueue.claim(first, LIVE[0]), "parked")
        store.update_state({"quiet_until": int(time.time() * 1000) - 1})  # it ran out
        self.assertEqual(playqueue.claim(first, LIVE[0]), "parked")
        self.assertEqual(playqueue.ready(), [])
        fresh = self.reply(self.text(3), "c", "c:1")  # a reply after quiet plays as usual
        self.assertEqual(playqueue.claim(fresh, LIVE[1]), "go")
        playqueue.finish(fresh)
        player.set_quiet("off")
        self.assertEqual(playqueue.claim(second, LIVE[1]), "parked")
        self.assertTrue(store.load_state()["enabled"])  # Auto-read stays as it was

    def test_manual_reads_and_picked_replies_play_during_quiet(self):
        player.set_quiet("on")
        held = self.reply(self.text(1), "a", "a:1")
        self.assertTrue(sr.speak_manual("Read this one now."))
        manual = self.spawn.call_args.kwargs["queue_id"]
        self.assertEqual(playqueue.claim(manual, LIVE[0]), "go")
        playqueue.finish(manual)
        self.assertEqual(playqueue.claim(held, LIVE[1]), "parked")
        self.assertTrue(sr.play_queued(held)[0])
        self.assertEqual(playqueue.claim(held, LIVE[1]), "asked")

    def test_when_it_is_quiet(self):
        self.assertFalse(store.is_quiet({}))
        self.assertFalse(store.is_quiet({"quiet_until": 0}))
        self.assertFalse(store.is_quiet({"quiet_until": "soon"}))
        self.assertTrue(store.is_quiet({"quiet_until": store.QUIET_ALWAYS}))
        self.assertTrue(store.is_quiet({"quiet_until": 2_000}, now=1.9))
        self.assertFalse(store.is_quiet({"quiet_until": 2_000}, now=2.0))

    def test_cli(self):
        with mock.patch.object(sr.sys, "argv", ["speak_response.py", "--quiet", "on"]), \
                mock.patch("builtins.print") as out, self.assertRaises(SystemExit) as done:
            sr.main()
        self.assertEqual(done.exception.code, 0)
        out.assert_called_once_with("Quiet until you turn it off.")
        self.assertEqual(store.load_state()["quiet_until"], store.QUIET_ALWAYS)


if __name__ == "__main__":
    unittest.main()
