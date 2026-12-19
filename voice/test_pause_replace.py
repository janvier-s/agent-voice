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


class FakeFfplay:
    """Stands in for one ffplay: records what is written; stderr is at EOF at once."""
    started = []

    def __init__(self, args, **_kwargs):
        self.args = args
        self.pid = 40000 + len(FakeFfplay.started)
        self.written = bytearray()
        self.returncode = None
        read, write = os.pipe()
        os.close(write)
        self.stderr = os.fdopen(read, "rb")
        self.stdin = self
        self.closed = False
        FakeFfplay.started.append(self)

    def write(self, data):
        if self.returncode is not None or self.closed:
            raise BrokenPipeError
        self.written += data

    def flush(self):
        pass

    def close(self):
        self.closed = True

    def poll(self):
        return self.returncode

    def kill(self):
        self.returncode = -9

    def wait(self, timeout=None):
        return self.returncode


class InstantPauseTests(unittest.TestCase):
    """Pause kills ffplay at once and keeps what was not heard; resume plays it on a new one."""
    RATE = 1000

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = pathlib.Path(folder.name)
        for name, value in (("HERE", root), ("STATE", root / ".voice-state"), ("STATE_LOCK", root / ".voice-state.lock"),
                            ("STOP_GENERATION", root / ".voice-stop"), ("PIDFILE", root / ".voice-play.pid"),
                            ("PAUSE", root / ".voice-pause")):
            patcher = mock.patch.object(store, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        FakeFfplay.started = []
        for target, value in ((player.subprocess, "Popen"), (player.time, "sleep")):
            patcher = mock.patch.object(target, value, FakeFfplay if value == "Popen" else self.sleep)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.clock = [100.0]
        patcher = mock.patch.object(player.time, "monotonic", side_effect=lambda: self.clock[0])
        patcher.start()
        self.addCleanup(patcher.stop)
        self.clip = mock.Mock()
        self.clip.live.return_value = True
        self.audio = bytes(range(1, 201)) * 20  # 2 s at 1000 Hz, no zero bytes
        self.on_sleep = None

    def sleep(self, seconds):
        self.clock[0] += seconds
        if self.on_sleep:
            self.on_sleep()

    def heard(self, out, seconds):
        """ffplay's status line says `seconds` are heard now."""
        out._clock = (seconds, self.clock[0])

    def test_status_line_gives_the_heard_position(self):
        self.assertEqual(float(player._CLOCK.match(b"   12.34 M-A:  0.000 fd=   0 aq=    3KB vq=    0KB sq=    0B ").group(1)), 12.34)
        self.assertEqual(float(player._CLOCK.match(b"  -0.03 M-A:  0.000 fd=   0").group(1)), -0.03)
        self.assertIsNone(player._CLOCK.match(b"    nan M-A:    nan fd=   0 aq=    3KB"))

    def test_pause_drops_the_queue_at_once_and_resume_goes_on_from_the_heard_sample(self):
        out = player._Output("ffplay", self.RATE, self.clip)
        first = FakeFfplay.started[0]
        self.assertIn("-stats", first.args)
        block = 200  # 0.1 s
        for i in range(10):  # 1 s written
            out.write(self.audio[i * block:(i + 1) * block])
        self.heard(out, 0.6)  # ffplay started late: 0.4 s still queued
        self.assertAlmostEqual(out.ahead(), 0.4)
        store.set_paused(os.getpid())
        out.write(self.audio[10 * block:11 * block])  # sees the pause before writing
        self.assertEqual(first.returncode, -9)  # silent now, not after the queue plays out
        self.assertEqual(len(FakeFfplay.started), 1)  # and no ffplay while paused
        self.assertFalse(store.PIDFILE.exists())
        self.assertAlmostEqual(out.ahead(), 0.5)  # 0.4 s unheard + the block held
        store.set_paused(None)
        self.assertTrue(out.resume(self.clip))
        second = FakeFfplay.started[1]
        self.assertEqual(store.PIDFILE.read_text(), str(second.pid))
        out.write(self.audio[11 * block:12 * block])
        heard = first.written[:int(0.6 * self.RATE) * 2]
        self.assertEqual(bytes(heard + second.written), self.audio[:12 * block])  # nothing skipped or repeated

    def test_a_pause_while_waiting_on_the_lead_suspends_at_once(self):
        out = player._Output("ffplay", self.RATE, self.clip)
        for i in range(6):
            out.write(self.audio[i * 200:(i + 1) * 200])
        self.heard(out, 0.0)
        self.on_sleep = lambda: store.set_paused(os.getpid())  # pressed during the first wait
        out.write(self.audio[1200:1400])
        self.assertTrue(out.suspended)
        self.assertEqual(FakeFfplay.started[0].returncode, -9)
        self.assertAlmostEqual(out.ahead(), 0.68)  # 0.02 s was heard during the wait

    def test_resume_after_stop_starts_nothing(self):
        out = player._Output("ffplay", self.RATE, self.clip)
        out.write(self.audio[:200])
        store.set_paused(os.getpid())
        out.write(self.audio[200:400])
        self.clip.live.return_value = False
        store.set_paused(None)
        self.assertFalse(out.resume(self.clip))
        self.assertEqual(len(FakeFfplay.started), 1)

    def test_nothing_held_waits_for_real_audio_before_starting_ffplay(self):
        out = player._Output("ffplay", self.RATE, self.clip)
        out.write(self.audio[:200])
        self.heard(out, 0.2)
        out.suspend()
        out.discard()  # e.g. a seek while paused
        self.assertTrue(out.resume(self.clip))
        out.silence(0.1)  # filler never starts an ffplay that would idle (and skip audio later)
        self.assertEqual(len(FakeFfplay.started), 1)
        out.write(self.audio[200:400])
        self.assertEqual(len(FakeFfplay.started), 2)
        self.assertEqual(bytes(FakeFfplay.started[1].written), self.audio[200:400])

    def test_hold_while_paused_suspends_waits_and_resumes(self):
        out = mock.Mock()
        clip = mock.Mock()
        clip.live.return_value = True
        store.set_paused(os.getpid())
        calls = []
        out.silence.side_effect = lambda _s: (calls.append("wait"), store.set_paused(None))
        with mock.patch.object(player, "_take_seek", return_value=None):
            self.assertIsNone(player._hold_while_paused(out, clip, calls.append))
        self.assertEqual([c[0] for c in out.method_calls[:3]], ["suspend", "silence", "resume"])
        self.assertEqual(calls, [True, "wait", False])


if __name__ == "__main__":
    unittest.main()
