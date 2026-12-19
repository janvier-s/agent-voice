"""Replies queue instead of interrupting; manual reads, skip, clear and Stop; the workspace intro."""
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

LIVE = (os.getpid(), os.getppid())  # two live pids stand in for two waiting workers


class QueueTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = pathlib.Path(folder.name)
        for name, value in (("HERE", root), ("HISTORY", root / ".voice-history.json"),
                            ("STATE", root / ".voice-state"), ("STATE_LOCK", root / ".voice-state.lock"),
                            ("STOP_GENERATION", root / ".voice-stop"), ("PIDFILE", root / ".voice-play.pid"),
                            ("PAUSE", root / ".voice-pause"), ("FOCUSED_WORKSPACE", root / ".voice-focused")):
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

    def reply(self, text, session, message, workspace="Scratch", agent="codex"):
        data = {"last_assistant_message": text, "lastUserInput": "A question", "orcaCapture": True,
                "source": "orca", "sessionID": session, "messageID": message, "cwd": f"/w/{workspace}",
                "workspace": workspace, "agent": agent}
        with mock.patch.object(sr.sys, "stdin", io.StringIO(json.dumps(data))):
            sr.hook_mode()
        return self.spawn.call_args.kwargs["queue_id"]

    def text(self, n):
        return f"Reply number {n} explains a different change in enough words to be its own turn. " * 2

    def test_replies_queue_in_order_and_never_interrupt(self):
        with mock.patch.object(player, "stop_previous") as stop, mock.patch.object(player, "skip") as skip:
            first = self.reply(self.text(1), "a", "a:1")
            second = self.reply(self.text(2), "b", "b:1", workspace="02-scratch")
            third = self.reply(self.text(3), "c", "c:1")
        stop.assert_not_called()
        skip.assert_not_called()
        self.assertEqual([e["id"] for e in playqueue.waiting()], [first, second, third])
        self.assertEqual(playqueue.waiting()[1]["workspace"], "02-scratch")
        self.assertEqual(playqueue.waiting()[1]["agent"], "codex")
        # Workers claim in turn: only the head plays, the next waits until it finishes.
        self.assertEqual(playqueue.claim(second, LIVE[1]), "wait")
        self.assertEqual(playqueue.claim(first, LIVE[0]), "go")
        self.assertEqual(playqueue.claim(second, LIVE[1]), "wait")
        playqueue.finish(first)
        self.assertEqual(playqueue.claim(second, LIVE[1]), "go")
        self.assertEqual(playqueue.claim(third, LIVE[0]), "wait")

    def test_a_newer_turn_of_the_same_session_replaces_its_waiting_reply(self):
        playing = self.reply(self.text(0), "a", "a:0")
        self.assertEqual(playqueue.claim(playing, LIVE[0]), "go")
        old = self.reply(self.text(1), "a", "a:1")
        other = self.reply(self.text(2), "b", "b:1")
        new = self.reply(self.text(3), "a", "a:2")
        self.assertEqual([e["id"] for e in playqueue.waiting()], [other, new])
        self.assertEqual(playqueue.claim(old, LIVE[1]), "gone")
        self.assertTrue(playqueue.playing()["id"] == playing)  # the playing read is never replaced

    def test_the_queue_holds_eight_and_drops_the_oldest(self):
        ids = [self.reply(self.text(n), f"s{n}", f"s{n}:1") for n in range(10)]
        self.assertEqual([e["id"] for e in playqueue.waiting()], ids[2:])
        self.assertEqual(len(store.load_history()), 20)  # dropped replies stay in History

    def test_manual_reads_go_first_and_skip_the_current_read(self):
        playing = self.reply(self.text(0), "a", "a:0")
        self.assertEqual(playqueue.claim(playing, LIVE[0]), "go")
        waiting = self.reply(self.text(1), "b", "b:1")
        with mock.patch.object(player, "skip") as skip:
            self.assertTrue(sr.speak_manual("Read this one now."))
        skip.assert_called_once()
        manual = self.spawn.call_args.kwargs["queue_id"]
        self.assertEqual([e["id"] for e in playqueue.waiting()], [manual, waiting])

    def test_skip_ends_only_the_current_read(self):
        playing = self.reply(self.text(0), "a", "a:0")
        self.assertEqual(playqueue.claim(playing, LIVE[0]), "go")
        waiting = self.reply(self.text(1), "b", "b:1")
        clip = player._Clip("orca", False, store.read_stop_generation(), {})
        store.set_paused(os.getpid())
        self.assertTrue(player.skip("test"))
        self.assertFalse(clip.current())  # this process is the playing worker here
        self.assertIsNone(store.paused_pid())
        self.assertEqual([e["id"] for e in playqueue.waiting()], [waiting])
        playqueue.finish(playing)
        store.skip_path().unlink()
        self.assertFalse(player.skip("nothing"))

    def test_clear_queue_keeps_the_current_read_and_stop_clears_everything(self):
        playing = self.reply(self.text(0), "a", "a:0")
        self.assertEqual(playqueue.claim(playing, LIVE[0]), "go")
        self.reply(self.text(1), "b", "b:1")
        self.reply(self.text(2), "c", "c:1")
        self.assertEqual(playqueue.clear(), 2)
        self.assertEqual(playqueue.playing()["id"], playing)
        self.reply(self.text(3), "d", "d:1")
        player.stop_previous("panel Stop button")
        self.assertEqual(playqueue.entries(), [])

    def test_the_duplicate_fix_still_gives_one_queue_entry_per_turn(self):
        self.reply(self.text(1), "a", "a:1")
        data = {"last_assistant_message": self.text(1), "lastUserInput": "A question", "cwd": "/w/Scratch/sub",
                "session_id": "claude-1"}
        with mock.patch.object(sr.sys, "stdin", io.StringIO(json.dumps(data))):
            sr.hook_mode()
        self.assertEqual(self.spawn.call_count, 1)
        self.assertEqual(len(playqueue.waiting()), 1)

    def test_a_waiting_worker_leaves_when_removed_or_stopped(self):
        clip = player._Clip("orca", False, store.read_stop_generation(), {})
        first = self.reply(self.text(1), "a", "a:1")
        self.assertTrue(player._wait_for_turn(first, clip, "orca"))
        second = self.reply(self.text(2), "b", "b:1")
        with mock.patch.object(player.time, "sleep", side_effect=lambda _s: playqueue.clear()):
            self.assertFalse(player._wait_for_turn(second, clip, "orca"))  # cleared while waiting
        third = self.reply(self.text(3), "c", "c:1")
        with mock.patch.object(player.time, "sleep", side_effect=lambda _s: player.stop_previous("Stop")):
            self.assertFalse(player._wait_for_turn(third, clip, "orca"))

    def test_private_queue_has_no_previews(self):
        store.update_state({"record_history": False})
        self.reply(self.text(1), "a", "a:1")
        self.assertEqual(playqueue.waiting()[0]["preview"], "")

    def test_cli_skip_and_clear(self):
        for flag, expected in (("--skip", "Nothing is playing."), ("--clear-queue", "The queue is empty.")):
            out = io.StringIO()
            with mock.patch.object(sr.sys, "argv", ["speak_response.py", flag]), \
                    mock.patch.object(sr.sys, "stdout", out), self.assertRaises(SystemExit):
                sr.main()
            self.assertEqual(out.getvalue().strip(), expected)


class IntroTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        patcher = mock.patch.object(store, "FOCUSED_WORKSPACE", pathlib.Path(folder.name) / "focused")
        patcher.start()
        self.addCleanup(patcher.stop)

    def intro(self, state=None, source="orca", workspace="02-scratch", key="w2", agent="codex", focus=None, now=1000.0):
        return player.intro_text(dict({"announce_workspace": True}, **(state or {})), source, workspace, key, agent,
                                 focus or {"workspaceId": key}, now)

    def test_names_are_spoken_naturally(self):
        self.assertEqual(player.speakable_workspace("/Users/me/Work/00-09-system/02-scratch/"), "02 scratch")
        self.assertEqual(player.speakable_workspace("agent_voice-opencode"), "agent voice opencode")
        self.assertEqual(self.intro(), "From 02 scratch, Codex.")
        self.assertEqual(self.intro(agent=""), "From 02 scratch.")

    def test_when_an_intro_is_given(self):
        recent = {"last_read": {"workspace": "w2", "time": 950.0}}
        self.assertEqual(self.intro(recent), "")  # same workspace, under two minutes
        self.assertTrue(self.intro({"last_read": {"workspace": "w2", "time": 800.0}}))  # over two minutes
        self.assertTrue(self.intro({"last_read": {"workspace": "w1", "time": 990.0}}))  # another workspace
        self.assertEqual(self.intro({"announce_workspace": False}), "")
        self.assertEqual(self.intro(source="manual"), "")
        self.assertEqual(self.intro(workspace=""), "")
        store.FOCUSED_WORKSPACE.write_text(json.dumps({"workspaceId": "w2", "path": "/w/02-scratch"}), encoding="utf-8")
        self.assertEqual(self.intro(), "")  # the focused workspace needs no intro
        self.assertTrue(self.intro(key="w3", focus={"workspaceId": "w3"}))

    def test_chime_is_short_quiet_pcm(self):
        pcm = player.chime(24000)
        self.assertEqual(len(pcm) % 2, 0)
        self.assertLess(len(pcm) / 2 / 24000, 0.5)
        import array
        samples = array.array("h", pcm)
        self.assertLess(max(abs(s) for s in samples), 32767 * 0.15)

    def test_intro_plays_before_sentence_one_without_shifting_rows(self):
        import engines
        speech = engines.Speech()
        speech.sample_rate = 1000
        speech.lines = ["One.", "Two."]
        speech.put(b"\1\0" * 1000, [0.0])
        speech.put(b"\2\0" * 1000, [0.0])
        speech.finish()
        output = mock.Mock(sample_rate=1000)
        output.ahead.return_value = 0.0
        written = []
        output.write.side_effect = lambda pcm: written.append(pcm)
        rows = []
        intro = (1000, b"\7\0" * 300)
        with mock.patch.object(player, "_Output", return_value=output), mock.patch.object(player, "_wait_for_exit"), \
                mock.patch.object(store, "load_state", return_value=dict(store.DEFAULT_STATE)), \
                mock.patch.object(store, "write_status", side_effect=lambda kind, data: rows.append(dict(data))):
            player._play("", "", mock.Mock(), speech, store.DEFAULT_RATE, {"preview": "x"}, 1, intro)
        audio = b"".join(written)
        self.assertTrue(audio.startswith(b"\7\0" * 300))
        self.assertEqual(rows[0]["lines"], ["One.", "Two."])
        self.assertEqual(rows[0]["sentence"], 1)
        self.assertEqual(rows[0]["positionMs"], 0)
        self.assertEqual(rows[0]["wordIndex"], 0)


class HiddenPanelTests(unittest.TestCase):
    """Auto-read pauses while the AgentVoice panel is hidden, unless Keep reading is on."""

    setUp = QueueTests.setUp
    text = QueueTests.text

    def reply(self, text, session, message):
        self.spawn.reset_mock()
        try:
            QueueTests.reply(self, text, session, message)
        except AttributeError:
            pass  # nothing was spawned

    def hide(self, hidden=True):
        store.update_state({"panel_hidden": hidden})

    def claim(self, entry, n=0):
        return playqueue.claim(entry, LIVE[n], player.hidden_pause(store.load_state()))

    def age(self, entry, seconds):
        with store.state_lock():
            queue = playqueue._load()
            next(e for e in queue if e["id"] == entry)["time"] -= seconds
            playqueue._save(queue)

    def queued(self, *sessions):
        self.sent = getattr(self, "sent", 0)
        ids = []
        for session in sessions:
            self.sent += 1
            ids.append(QueueTests.reply(self, self.text(self.sent), session, f"{session}:{self.sent}"))
        return ids

    def test_replies_while_hidden_wait_and_play_in_order_on_return(self):
        self.hide()
        first, second = self.queued("a", "b")
        self.assertTrue(any(e.get("role") == "assistant" for e in store.load_history()))
        self.assertTrue(store.load_state()["enabled"])  # the saved preference is untouched
        self.assertEqual([e["id"] for e in playqueue.waiting()], [first, second])
        self.assertEqual(self.claim(first), "parked")
        self.assertEqual(self.claim(second, 1), "parked")
        self.assertIsNone(playqueue.playing())
        self.assertEqual(playqueue.ready(hidden=True), [])  # never shelves a paused read
        self.hide(False)
        self.assertEqual(self.claim(second, 1), "wait")
        self.assertEqual(self.claim(first), "go")
        playqueue.finish(first)
        self.assertEqual(self.claim(second, 1), "go")

    def test_hidden_replies_keep_the_latest_per_session_and_the_cap(self):
        self.hide()
        old, other, new = self.queued("a", "b", "a")
        self.assertEqual([e["id"] for e in playqueue.waiting()], [other, new])
        self.assertEqual(self.claim(old), "gone")
        self.queued(*"cdefghi")
        self.assertEqual(len(playqueue.waiting()), playqueue.CAP)
        self.assertNotIn(other, [e["id"] for e in playqueue.waiting()])

    def test_a_reply_that_waited_too_long_is_held_and_blocks_nothing(self):
        self.hide()
        old, recent = self.queued("a", "b")
        self.claim(old)
        self.claim(recent, 1)
        self.age(old, playqueue.HOLD_AFTER + 1)
        self.hide(False)
        self.assertEqual(self.claim(recent, 1), "go")  # whichever worker looks first
        playqueue.finish(recent)
        self.assertEqual(self.claim(old), "parked")
        self.assertTrue(playqueue.waiting()[0]["held"])
        self.assertEqual(playqueue.ready(), [])
        # Picked by the user: it plays, even with the panel hidden again.
        self.hide()
        self.assertEqual(sr.play_queued(old), (True, "Reading the selected reply aloud."))
        self.assertNotIn("held", playqueue.waiting()[0])
        clip = player._Clip("orca", False, store.read_stop_generation(), {})
        self.assertTrue(player._wait_for_turn(old, clip, "orca"))
        self.assertEqual(clip.source, "manual")
        self.assertFalse(sr.play_queued(old)[0])  # no longer waiting

    def test_held_replies_are_the_first_to_go_past_the_cap(self):
        self.hide()
        old, = self.queued("a")
        playqueue.hold()
        self.queued(*"bcdefghi")
        self.assertEqual(len(playqueue.waiting()), playqueue.CAP)
        self.assertNotIn(old, [e["id"] for e in playqueue.waiting()])

    def test_picking_a_reply_ends_the_current_read_and_goes_first(self):
        current, second, third = self.queued("a", "b", "c")
        self.assertEqual(self.claim(current), "go")
        with mock.patch.object(player, "skip") as skip:
            sr.play_queued(third)
        skip.assert_called_once()
        playqueue.finish(current)
        self.assertEqual(self.claim(second), "wait")
        self.assertEqual(self.claim(third, 1), "asked")

    def test_waiting_long_with_the_panel_showing_is_not_held(self):
        first, second = self.queued("a", "b")
        self.claim(first)
        self.claim(second, 1)
        self.age(second, playqueue.HOLD_AFTER + 1)
        playqueue.finish(first)
        self.assertEqual(self.claim(second, 1), "go")

    def test_clear_stop_and_auto_read_off_still_empty_it(self):
        self.hide()
        self.queued("a", "b")
        self.assertEqual(playqueue.clear(), 2)
        self.queued("c")
        playqueue.hold()
        player.stop_previous("test")
        self.assertEqual(playqueue.waiting(), [])
        store.update_state({"enabled": False})
        self.reply(self.text(9), "z", "z:9")
        self.spawn.assert_not_called()
        self.assertEqual(playqueue.waiting(), [])

    def test_an_interrupted_read_goes_back_to_the_head_and_resumes(self):
        current, second = self.queued("a", "b")
        path = store.HERE / "reply.txt"
        path.write_text("One. Two. Three.", encoding="utf-8")
        reads = []

        def read(prose, ffplay, ffmpeg, clip, source, cwd, ws, entry, label, start, workspace, agent, resumed):
            reads.append((start, resumed))
            if len(reads) == 1:
                self.hide()
                clip.resume_at = 2

        def sleep(_seconds):
            self.assertEqual([e["id"] for e in playqueue.waiting()], [current, second])
            self.assertTrue(playqueue.waiting()[0]["parked"])
            self.hide(False)

        with mock.patch.object(player, "find_ffplay", return_value="ffplay"), \
                mock.patch.object(player.engines, "find_ffmpeg", return_value=""), \
                mock.patch.object(player, "_read_when_ready", side_effect=read), \
                mock.patch.object(player.time, "sleep", side_effect=sleep):
            player.worker_mode(str(path), source="orca", queue_id=current)
        self.assertEqual(reads, [(1, False), (2, True)])
        self.assertEqual([e["id"] for e in playqueue.waiting()], [second])

    def test_an_interrupted_read_gives_way_to_a_newer_reply_of_its_session(self):
        current, = self.queued("a")
        self.assertEqual(self.claim(current), "go")
        newer, = self.queued("a")
        playqueue.park(current)
        self.assertEqual([e["id"] for e in playqueue.waiting()], [newer])

    def test_keep_reading_overrides_the_hidden_panel(self):
        store.update_state({"panel_hidden": True, "read_when_hidden": True})
        self.reply(self.text(1), "a", "a:1")
        self.spawn.assert_called_once()
        self.assertFalse(player.hidden_pause(store.load_state()))

    def test_manual_reads_still_play_while_hidden(self):
        state = dict(store.DEFAULT_STATE, panel_hidden=True)
        self.assertTrue(player.hidden_pause(state))
        self.assertTrue(player.playback_allowed("manual", False, state))  # never muted mid-sentence either

    def play(self, source, hidden_after):
        import engines
        speech = engines.Speech()
        speech.sample_rate = 1000
        speech.lines = ["One.", "Two.", "Three."]
        for value in (1, 2, 3):
            speech.put(bytes([value, 0]) * 1000, [0.0])
        speech.finish()
        output = mock.Mock(sample_rate=1000)
        output.ahead.return_value = 0.0
        written = []
        output.write.side_effect = lambda pcm: written.append(pcm)
        state = dict(store.DEFAULT_STATE)
        sentences = []

        def load_state():
            return dict(state, panel_hidden=len(sentences) >= hidden_after)

        def write_status(kind, data):
            if data.get("sentence") not in sentences and data.get("sentence"):
                sentences.append(data["sentence"])

        with mock.patch.object(player, "_Output", return_value=output), \
                mock.patch.object(player, "_wait_for_exit", return_value="finished"), \
                mock.patch.object(store, "load_state", side_effect=load_state), \
                mock.patch.object(store, "write_status", side_effect=write_status):
            clip = self.clip = mock.Mock()
            clip.live.return_value = True
            reason = player._play("", "", clip, speech, store.DEFAULT_RATE, {"preview": "x", "source": source}, 1)
        return reason, b"".join(written), output

    def test_hiding_mid_read_finishes_the_sentence_then_stops(self):
        reason, audio, output = self.play("orca", hidden_after=1)
        self.assertEqual(reason, player.HIDDEN_REASON)
        self.assertEqual(self.clip.resume_at, 2)
        self.assertIn(b"\1\0" * 1000, audio)  # the whole first sentence
        self.assertNotIn(b"\2\0", audio)
        output.proc.stdin.close.assert_called_once()  # ended by draining ffplay, not by a kill mid-sentence

    def test_a_manual_read_goes_on_while_hidden(self):
        reason, audio, _ = self.play("manual", hidden_after=1)
        self.assertEqual(reason, "finished")
        self.assertIn(b"\3\0", audio)


if __name__ == "__main__":
    unittest.main()
