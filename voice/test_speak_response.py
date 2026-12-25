import asyncio
import io
import json
import os
import pathlib
import sys
import tempfile
import threading
import time
import types
import unittest
from contextlib import contextmanager
from unittest import mock

import engines
import player
import playqueue
import speak_response as sr
import store
import transcripts

# Keep log writes from tests that do not patch store.HERE out of the real voice folder.
_LOG_DIR = tempfile.TemporaryDirectory()
_LOG_PATCHES = [
    mock.patch.object(store, "_error_log", lambda: pathlib.Path(_LOG_DIR.name) / ".voice-last-error.log"),
    mock.patch.object(store, "_playback_log", lambda: pathlib.Path(_LOG_DIR.name) / ".voice-playback.log"),
]


def setUpModule():
    for patch in _LOG_PATCHES:
        patch.start()


def tearDownModule():
    for patch in _LOG_PATCHES:
        patch.stop()
    _LOG_DIR.cleanup()


class FakeStdin:
    def __init__(self, pid, events):
        self.pid = pid
        self.events = events

    def write(self, data):
        self.events.append(("write", self.pid, data))

    def flush(self):
        pass

    def close(self):
        self.events.append(("close", self.pid))


class FakeProcess:
    def __init__(self, pid, events, poll_after=2, finish_event=None, stderr=b""):
        self.pid = pid
        self.stderr = io.BytesIO(stderr)
        self.events = events
        self.poll_after = poll_after
        self.finish_event = finish_event
        self.polls = 0
        self.killed = False
        self.finished = False
        self.stdin = FakeStdin(pid, events)

    def poll(self):
        if self.killed or self.finished:
            return 0
        if self.finish_event is not None:
            return 0 if self.finish_event.is_set() else None
        self.polls += 1
        return 0 if self.polls >= self.poll_after else None

    def wait(self):
        self.events.append(("wait", self.pid))
        self.finished = True
        return 0

    def kill(self):
        self.events.append(("kill", self.pid))
        self.killed = True
        self.finished = True


def process_factory(events, poll_after=2, on_start=None, finish_event=None):
    next_pid = [1000]

    def factory(*_args, **_kwargs):
        next_pid[0] += 1
        pid = next_pid[0]
        events.append(("start", pid))
        if on_start is not None:
            on_start(pid)
        return FakeProcess(pid, events, poll_after=poll_after, finish_event=finish_event)

    return factory


def edge_module(communicate):
    module = types.ModuleType("edge_tts")
    module.Communicate = communicate
    return module


def fake_engine(communicate, sample_rate=24_000):
    """Stand-in for engines.start: each audio part of the fake Communicate is one sentence."""

    def start(text, voice, rate, clip, _ffmpeg):
        speech = engines.Speech()
        speech.sample_rate = sample_rate
        speech.engine = "fake"

        def run():
            async def produce():
                async for part in communicate(text, voice, rate=rate).stream():
                    if not clip.live():
                        return
                    if part["type"] == "audio":
                        speech.put(part["data"])

            try:
                asyncio.run(produce())
            finally:
                speech.finish()

        threading.Thread(target=run, daemon=True).start()
        return speech

    return start


class SpeakResponseTests(unittest.TestCase):
    def setUp(self):
        # OpenCode is opted in and the voice set up, so these tests can play its replies.
        for patcher in (mock.patch.dict(store.DEFAULT_STATE, {"focused_workspace_only": False, "opencode_integration": True}),
                        mock.patch.object(engines, "needs_setup", return_value=False)):
            patcher.start()
            self.addCleanup(patcher.stop)
        history_dir = tempfile.TemporaryDirectory()
        self.addCleanup(history_dir.cleanup)
        history_patcher = mock.patch.object(
            store, "HISTORY", pathlib.Path(history_dir.name) / ".voice-history.json"
        )
        history_patcher.start()
        self.addCleanup(history_patcher.stop)

    def test_opt_out_keeps_existing_entries_without_appending(self):
        with mock.patch.object(store, "STATE_LOCK", store.HISTORY.parent / "lock"), mock.patch.object(
                store, "STATE", store.HISTORY.parent / "state"):
            store.record_history("before")
            store.update_state({"record_history": False})
            store.record_history("private", "private reply")
            self.assertEqual([e["text"] for e in store.load_history()], ["before"])

    def test_sentence_transport_reuses_audio_and_retains_order(self):
        speech = engines.Speech()
        speech.sample_rate = 24000
        for pcm in (b"aa", b"bb", b"cc"):
            speech.put(pcm)
        speech.finish()
        with mock.patch.object(player, "_Output"), mock.patch.object(player, "_wait_for_exit"), \
                mock.patch.object(store, "PIDFILE", store.HISTORY.parent / "pid"), \
                mock.patch.object(store, "STATE_LOCK", store.HISTORY.parent / "lock"), \
                mock.patch.object(player, "_speak_sentence", side_effect=[None, 1, 2, None, None]) as play:
            player._play("ffplay", "ffmpeg", mock.Mock(), speech, "+0%")
            self.assertEqual([c.args[3] for c in play.call_args_list], [b"aa", b"bb", b"aa", b"bb", b"cc"])

    def test_opencode_background_flag_is_honored(self):
        self.assertTrue(transcripts.is_background_run({"background": True}))
        self.assertFalse(transcripts.is_background_run({"background": False}))

    def test_background_prefixes_and_environment_are_muted(self):
        for prefix in ("[Automation", "[Orca: a scheduled", "[Orca: cron", "[Message]", "[Orca: worker"):
            self.assertTrue(transcripts.is_background_run({"lastUserInput": prefix + " test"}))
        with mock.patch.dict(os.environ, {"ORCA_AUTOMATION_ID": "automation-1"}):
            self.assertTrue(transcripts.is_background_run({}))

    def test_background_claim_does_not_advance_playback_hash(self):
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(store, "STATE", pathlib.Path(dir) / ".voice-state"), \
                mock.patch.object(store, "STATE_LOCK", pathlib.Path(dir) / ".voice-state.lock"):
            store.save_state(dict(store.DEFAULT_STATE, last_hash="unchanged"))
            claimed = sr.claim_response({
                "source": "opencode",
                "background": True,
                "messageID": "background-message",
            }, "Background sentence one. Background sentence two.")
            self.assertIsNone(claimed)
            self.assertEqual(store.load_state()["last_hash"], "unchanged")

    def test_hook_metadata_and_dispatch_markers_are_muted(self):
        self.assertTrue(transcripts.is_background_run({"hook_event_name": "SubagentStop"}))
        self.assertTrue(transcripts.is_background_run({"agent_transcript_path": "/tmp/child.jsonl"}))
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertFalse(transcripts.is_background_run({"background_tasks": ["task-1"]}))
            self.assertFalse(transcripts.is_background_run({"session_crons": {"cron-1": {}}}))
        self.assertTrue(transcripts.is_background_run({"metadata": {"source": "automation"}}))
        self.assertTrue(transcripts.is_background_run({"automation": {"id": "auto-1"}}))
        self.assertTrue(transcripts.is_background_run({"lastUserInput": "[Orca sent this automation run. No person sent a new message.]"}))
        self.assertTrue(transcripts.is_background_run({"lastUserInput": "[Orca sent this background update. No person sent a new message.]"}))
        self.assertTrue(transcripts.is_background_run({"lastUserInput": "You are a dispatched worker. Your task ID is: task_123"}))
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertFalse(transcripts.is_background_run({"background_tasks": [], "session_crons": [], "lastUserInput": "Ordinary user prompt"}))
        with mock.patch.dict(os.environ, {"ORCA_AGENT_SESSION_ID": "session-1", "ORCA_STRUCTURED_SESSION": "structured-1"}, clear=True):
            self.assertFalse(transcripts.is_background_run({"lastUserInput": "Ordinary user prompt"}))

    def test_dispatched_transcript_prompt_is_extracted_and_muted(self):
        with tempfile.TemporaryDirectory() as dir:
            root = pathlib.Path(dir)
            transcript = root / "dispatch.jsonl"
            marker = "You are working inside Orca. You are a dispatched worker. Your task ID is: task_123"
            rows = [
                {"type": "user", "message": {"content": marker}},
                {"type": "assistant", "message": {"content": [{"type": "text", "text": "Background reply"}]}},
            ]
            transcript.write_text("\n".join(json.dumps(row) for row in rows), encoding="utf-8")
            self.assertEqual(transcripts.last_user_text(str(transcript)), marker)
            payload = json.dumps({"transcript_path": str(transcript)})
            with mock.patch.object(store, "HERE", root), \
                    mock.patch.object(store, "STATE", root / ".voice-state"), \
                    mock.patch.object(store, "STATE_LOCK", root / ".voice-state.lock"), \
                    mock.patch.object(player, "spawn_worker") as spawn, \
                    mock.patch.object(sr.sys, "stdin", new=io.StringIO(payload)):
                store.save_state(dict(store.DEFAULT_STATE, last_hash="unchanged"))
                sr.hook_mode()
                self.assertEqual(store.load_state()["last_hash"], "unchanged")
            spawn.assert_not_called()

    def test_last_user_text_skips_skill_text_and_other_harness_turns(self):
        with tempfile.TemporaryDirectory() as dir:
            transcript = pathlib.Path(dir) / "history.jsonl"
            rows = [
                {"type": "user", "message": {"content": "perfect"}},
                {"type": "user", "isMeta": True, "sourceToolUseID": "toolu_1",
                 "message": {"content": [{"type": "text", "text": "Base directory for this skill: /x"}]}},
                {"type": "user", "message": {"content": "<task-notification>done</task-notification>"}},
            ]
            transcript.write_text("\n".join(json.dumps(row) for row in rows), encoding="utf-8")
            self.assertEqual(transcripts.last_user_text(str(transcript)), "perfect")

    def test_transcript_marker_scan_handles_later_followups(self):
        with tempfile.TemporaryDirectory() as dir:
            transcript = pathlib.Path(dir) / "history.jsonl"
            rows = [
                {"type": "user", "message": {"content": "You are a dispatched worker. Your task ID is: task_123"}},
                {"type": "assistant", "message": {"content": [{"type": "text", "text": "Earlier reply"}]}},
                {"type": "user", "message": {"content": "Ordinary follow-up"}},
            ]
            transcript.write_text("\n".join(json.dumps(row) for row in rows), encoding="utf-8")
            self.assertEqual(transcripts.last_user_text(str(transcript)), "Ordinary follow-up")
            self.assertTrue(transcripts.is_background_run({"transcript_path": str(transcript)}))

    def test_assistant_markup_does_not_trigger_background_mute(self):
        with tempfile.TemporaryDirectory() as dir:
            transcript = pathlib.Path(dir) / "assistant.jsonl"
            row = {"type": "assistant", "message": {"content": [{"type": "text", "text": "Explain [Automation] markers"}]}}
            transcript.write_text(json.dumps(row), encoding="utf-8")
            with mock.patch.dict(os.environ, {}, clear=True):
                self.assertFalse(transcripts.is_background_run({"transcript_path": str(transcript)}))

    def test_message_identity_deduplicates_only_the_same_delivery(self):
        first = sr.response_hash("Same reply", "message-1")
        self.assertEqual(first, sr.response_hash("Same reply", "message-1"))
        self.assertNotEqual(first, sr.response_hash("Same reply", "message-2"))
        self.assertNotEqual(first, sr.response_hash("Different reply", "message-1"))

    def test_playback_lock_does_not_use_state_retry_limit(self):
        @contextmanager
        def fake_lock(*_args, **_kwargs):
            yield

        with mock.patch.object(store, "file_lock", side_effect=fake_lock) as locked:
            with store.playback_lock():
                pass
        locked.assert_called_once_with(store.PLAY_LOCK, attempts=None)

    def test_concurrent_duplicate_claim_has_one_winner(self):
        with tempfile.TemporaryDirectory() as dir:
            state_path = pathlib.Path(dir) / ".voice-state"
            lock_path = pathlib.Path(dir) / ".voice-state.lock"
            with mock.patch.object(store, "STATE", state_path), \
                    mock.patch.object(store, "STATE_LOCK", lock_path):
                store.save_state(dict(store.DEFAULT_STATE))
                original_load = store.load_state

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

                with mock.patch.object(store, "load_state", side_effect=slow_load):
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
            with mock.patch.object(store, "STATE", state_path), \
                    mock.patch.object(store, "STATE_LOCK", lock_path):
                store.save_state(dict(store.DEFAULT_STATE, enabled=True))
                original_load = store.load_state

                def slow_load():
                    time.sleep(0.05)
                    return original_load()

                barrier = threading.Barrier(3)
                errors = []

                def toggle():
                    try:
                        barrier.wait(timeout=5)
                        store.toggle_state("enabled")
                    except Exception as exc:
                        errors.append(exc)

                with mock.patch.object(store, "load_state", side_effect=slow_load):
                    threads = [threading.Thread(target=toggle, daemon=True) for _ in range(2)]
                    for thread in threads:
                        thread.start()
                    barrier.wait(timeout=5)
                    for thread in threads:
                        thread.join(timeout=5)
                self.assertEqual(errors, [])
                self.assertTrue(all(not thread.is_alive() for thread in threads))
                self.assertTrue(store.load_state()["enabled"])

    def test_opencode_disable_flag_prevents_playback(self):
        payload = json.dumps({
            "source": "opencode",
            "last_assistant_message": "Do not speak",
            "messageID": "message-1",
        })
        state = dict(store.DEFAULT_STATE, opencode_integration=False)
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(store, "STATE", pathlib.Path(dir) / ".voice-state"), \
                mock.patch.object(store, "STATE_LOCK", pathlib.Path(dir) / ".voice-state.lock"), \
                mock.patch.object(store, "load_state", return_value=state), \
                mock.patch.object(player, "spawn_worker") as spawn, \
                mock.patch.object(sr.sys, "stdin", new=io.StringIO(payload)):
            sr.hook_mode()
        spawn.assert_not_called()
        self.assertEqual(store.load_history(), [])

    def test_worker_state_patch_preserves_latest_reply_hash(self):
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(store, "STATE", pathlib.Path(dir) / ".voice-state"), \
                mock.patch.object(store, "STATE_LOCK", pathlib.Path(dir) / ".voice-state.lock"):
            store.save_state(dict(store.DEFAULT_STATE, last_hash="keep-me"))
            payload = json.dumps({"enabled": False, "last_hash": "stale-hash"})
            with mock.patch.object(sr.sys, "stdin", new=io.StringIO(payload)):
                sr.write_state_mode()
            saved = store.load_state()
            self.assertFalse(saved["enabled"])
            self.assertEqual(saved["last_hash"], "keep-me")

    def test_toggle_state_is_locked_and_persistent(self):
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(store, "STATE", pathlib.Path(dir) / ".voice-state"), \
                mock.patch.object(store, "STATE_LOCK", pathlib.Path(dir) / ".voice-state.lock"):
            store.save_state(dict(store.DEFAULT_STATE, enabled=True))
            toggled = store.toggle_state("enabled")
            self.assertFalse(toggled["enabled"])
            self.assertFalse(store.load_state()["enabled"])

    def test_playback_queue_serializes_full_multi_sentence_replies(self):
        with tempfile.TemporaryDirectory() as dir:
            root = pathlib.Path(dir)
            events = []
            communicated = []

            class Communicate:
                def __init__(self, prose, _voice, rate=None):
                    self.prose = prose
                    communicated.append(prose)

                async def stream(self):
                    for chunk in (b"one", b"two"):
                        await asyncio.sleep(0.02)
                        yield {"type": "audio", "data": self.prose.encode() + b":" + chunk}

            first = root / "first.txt"
            second = root / "second.txt"
            first_text = "First sentence alpha. Second sentence beta."
            second_text = "Third sentence gamma. Fourth sentence delta."
            first.write_text(first_text, encoding="utf-8")
            second.write_text(second_text, encoding="utf-8")
            errors = []

            def run(path):
                try:
                    player.worker_mode(str(path), source="opencode")
                except Exception as exc:
                    errors.append(exc)

            with mock.patch.object(store, "HERE", root), \
                    mock.patch.object(store, "STATE", root / ".voice-state"), \
                    mock.patch.object(store, "STATE_LOCK", root / ".voice-state.lock"), \
                    mock.patch.object(store, "PLAY_LOCK", root / ".voice-play.lock"), \
                    mock.patch.object(store, "STOP_GENERATION", root / ".voice-stop-generation"), \
                    mock.patch.object(store, "PIDFILE", root / ".voice-play.pid"), \
                    mock.patch.object(player, "find_ffplay", return_value="fake-ffplay"), \
                    mock.patch.object(player.subprocess, "Popen", side_effect=process_factory(events)), \
                    mock.patch.object(player.engines, "start", fake_engine(Communicate)):
                store.save_state(dict(store.DEFAULT_STATE, voice="piper:en_US-hfc_male-medium"))
                threads = [
                    threading.Thread(target=run, args=(first,), daemon=True),
                    threading.Thread(target=run, args=(second,), daemon=True),
                ]
                for thread in threads:
                    thread.start()
                for thread in threads:
                    thread.join(timeout=5)

            self.assertEqual(errors, [])
            self.assertTrue(all(not thread.is_alive() for thread in threads))
            self.assertEqual(set(communicated), {first_text, second_text})
            starts = [event for event in events if event[0] == "start"]
            self.assertEqual(len(starts), 2)
            first_pid, second_pid = starts[0][1], starts[1][1]
            self.assertLess(events.index(("wait", first_pid)), events.index(("start", second_pid)))
            self.assertFalse(any(event[0] == "kill" for event in events))

    def test_stop_cancels_current_and_older_queued_workers(self):
        with tempfile.TemporaryDirectory() as dir:
            root = pathlib.Path(dir)
            events = []
            started = threading.Event()
            queued_waiting = threading.Event()

            class Communicate:
                def __init__(self, _prose, _voice, rate=None):
                    pass

                async def stream(self):
                    yield {"type": "audio", "data": b"audio"}

            first = root / "first.txt"
            second = root / "second.txt"
            first.write_text("Current reply", encoding="utf-8")
            second.write_text("Queued reply", encoding="utf-8")
            errors = []

            def run(path):
                try:
                    player.worker_mode(str(path), source="opencode")
                except Exception as exc:
                    errors.append(exc)

            original_playback_lock = store.playback_lock

            @contextmanager
            def tracking_lock():
                if threading.current_thread().name == "queued-worker":
                    queued_waiting.set()
                with original_playback_lock():
                    yield

            with mock.patch.object(store, "HERE", root), \
                    mock.patch.object(store, "STATE", root / ".voice-state"), \
                    mock.patch.object(store, "STATE_LOCK", root / ".voice-state.lock"), \
                    mock.patch.object(store, "PLAY_LOCK", root / ".voice-play.lock"), \
                    mock.patch.object(store, "STOP_GENERATION", root / ".voice-stop-generation"), \
                    mock.patch.object(store, "PIDFILE", root / ".voice-play.pid"), \
                    mock.patch.object(player, "find_ffplay", return_value="fake-ffplay"), \
                    mock.patch.object(store, "playback_lock", tracking_lock), \
                    mock.patch.object(player.subprocess, "Popen", side_effect=process_factory(events, poll_after=1000, on_start=lambda _pid: started.set())), \
                    mock.patch.object(player.engines, "start", fake_engine(Communicate)):
                store.save_state(dict(store.DEFAULT_STATE))
                current = threading.Thread(target=run, args=(first,), name="current-worker", daemon=True)
                queued = threading.Thread(target=run, args=(second,), name="queued-worker", daemon=True)
                current.start()
                self.assertTrue(started.wait(timeout=2))
                queued.start()
                self.assertTrue(queued_waiting.wait(timeout=2))
                with mock.patch.object(player.os, "kill", side_effect=lambda pid, _sig: events.append(("kill", pid))):
                    player.stop_previous()
                current.join(timeout=5)
                queued.join(timeout=5)
                generation = store.read_stop_generation()

            self.assertEqual(errors, [])
            self.assertTrue(all(not thread.is_alive() for thread in (current, queued)))
            self.assertEqual(len([event for event in events if event[0] == "start"]), 1)
            self.assertEqual(generation, 1)
            self.assertTrue(any(event[0] == "kill" for event in events))

    def test_queued_background_worker_rechecks_mute_before_starting(self):
        with tempfile.TemporaryDirectory() as dir:
            root = pathlib.Path(dir)
            events = []
            waiting = threading.Event()
            communicated = []
            errors = []

            class Communicate:
                def __init__(self, prose, _voice, rate=None):
                    communicated.append(prose)

                async def stream(self):
                    yield {"type": "audio", "data": b"audio"}

            path = root / "background.txt"
            path.write_text("Background reply", encoding="utf-8")

            def run():
                try:
                    player.worker_mode(str(path), source="opencode", background=True)
                except Exception as exc:
                    errors.append(exc)

            original_playback_lock = store.playback_lock

            @contextmanager
            def tracking_lock():
                waiting.set()
                with original_playback_lock():
                    yield

            with mock.patch.object(store, "HERE", root), \
                    mock.patch.object(store, "STATE", root / ".voice-state"), \
                    mock.patch.object(store, "STATE_LOCK", root / ".voice-state.lock"), \
                    mock.patch.object(store, "PLAY_LOCK", root / ".voice-play.lock"), \
                    mock.patch.object(store, "STOP_GENERATION", root / ".voice-stop-generation"), \
                    mock.patch.object(store, "PIDFILE", root / ".voice-play.pid"), \
                    mock.patch.object(player, "find_ffplay", return_value="fake-ffplay"), \
                    mock.patch.object(player.subprocess, "Popen", side_effect=process_factory(events)), \
                    mock.patch.object(player.engines, "start", fake_engine(Communicate)):
                store.save_state(dict(store.DEFAULT_STATE, mute_background=False))
                with mock.patch.object(store, "playback_lock", tracking_lock):
                    with original_playback_lock():
                        thread = threading.Thread(target=run, daemon=True)
                        thread.start()
                        self.assertTrue(waiting.wait(timeout=2))
                        store.update_state({"mute_background": True})
                    thread.join(timeout=5)

            self.assertEqual(errors, [])
            self.assertFalse(thread.is_alive())
            self.assertEqual(events, [])
            self.assertEqual(communicated, [])

    def test_enabling_mute_stops_background_audio_during_playback(self):
        with tempfile.TemporaryDirectory() as dir:
            root = pathlib.Path(dir)
            events = []
            started = threading.Event()
            errors = []

            class Communicate:
                def __init__(self, _prose, _voice, rate=None):
                    pass

                async def stream(self):
                    yield {"type": "audio", "data": b"audio"}

            path = root / "background.txt"
            path.write_text("Background reply", encoding="utf-8")

            def run():
                try:
                    player.worker_mode(str(path), source="opencode", background=True)
                except Exception as exc:
                    errors.append(exc)

            with mock.patch.object(store, "HERE", root), \
                    mock.patch.object(store, "STATE", root / ".voice-state"), \
                    mock.patch.object(store, "STATE_LOCK", root / ".voice-state.lock"), \
                    mock.patch.object(store, "PLAY_LOCK", root / ".voice-play.lock"), \
                    mock.patch.object(store, "STOP_GENERATION", root / ".voice-stop-generation"), \
                    mock.patch.object(store, "PIDFILE", root / ".voice-play.pid"), \
                    mock.patch.object(player, "find_ffplay", return_value="fake-ffplay"), \
                    mock.patch.object(player.subprocess, "Popen", side_effect=process_factory(events, poll_after=1000, on_start=lambda _pid: started.set())), \
                    mock.patch.object(player.engines, "start", fake_engine(Communicate)):
                store.save_state(dict(store.DEFAULT_STATE, mute_background=False))
                thread = threading.Thread(target=run, daemon=True)
                thread.start()
                self.assertTrue(started.wait(timeout=2))
                store.update_state({"mute_background": True})
                thread.join(timeout=5)

            self.assertEqual(errors, [])
            self.assertFalse(thread.is_alive())
            self.assertTrue(any(event[0] == "kill" for event in events))
            self.assertFalse((root / ".voice-play.pid").exists())

    def test_stop_before_delayed_worker_uses_enqueue_ticket(self):
        with tempfile.TemporaryDirectory() as dir:
            root = pathlib.Path(dir)
            events = []

            class Communicate:
                def __init__(self, *_args, **_kwargs):
                    pass

                async def stream(self):
                    yield {"type": "audio", "data": b"audio"}

            with mock.patch.object(store, "HERE", root), \
                    mock.patch.object(store, "STATE", root / ".voice-state"), \
                    mock.patch.object(store, "STATE_LOCK", root / ".voice-state.lock"), \
                    mock.patch.object(store, "PLAY_LOCK", root / ".voice-play.lock"), \
                    mock.patch.object(store, "STOP_GENERATION", root / ".voice-stop-generation"), \
                    mock.patch.object(store, "PIDFILE", root / ".voice-play.pid"), \
                    mock.patch.object(player, "find_ffplay", return_value="fake-ffplay"), \
                    mock.patch.object(player.subprocess, "Popen", side_effect=process_factory(events)), \
                    mock.patch.dict(os.environ, {}, clear=True), \
                    mock.patch.object(player.engines, "start", fake_engine(Communicate)):
                store.save_state(dict(store.DEFAULT_STATE))
                claimed = sr.claim_response({"source": "opencode", "messageID": "before-stop"}, "Reply")
                ticket = claimed
                player.stop_previous()
                path = root / "delayed.txt"
                path.write_text("Reply", encoding="utf-8")
                player.worker_mode(str(path), source="opencode", generation=ticket)
                self.assertEqual(events, [])
                self.assertEqual(store.read_stop_generation(), ticket + 1)
                newer = sr.claim_response({"source": "opencode", "messageID": "after-stop"}, "New reply")
                self.assertEqual(newer, ticket + 1)

    def test_stop_cleanup_preserves_a_replacement_pid(self):
        with tempfile.TemporaryDirectory() as dir:
            root = pathlib.Path(dir)
            with mock.patch.object(store, "STATE", root / ".voice-state"), \
                    mock.patch.object(store, "STATE_LOCK", root / ".voice-state.lock"), \
                    mock.patch.object(store, "STOP_GENERATION", root / ".voice-stop-generation"), \
                    mock.patch.object(store, "PIDFILE", root / ".voice-play.pid"):
                pidfile = root / ".voice-play.pid"
                pidfile.write_text("1001", encoding="utf-8")

                def replace_pid(_pid, _sig):
                    pidfile.write_text("1002", encoding="utf-8")

                with mock.patch.object(player.os, "kill", side_effect=replace_pid):
                    player.stop_previous()
                self.assertEqual(pidfile.read_text(encoding="utf-8"), "1002")

    def test_focused_workspace_id_and_path_matching(self):
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(store, "FOCUSED_WORKSPACE", pathlib.Path(dir) / ".voice-focused-workspace"), \
                mock.patch.dict(os.environ, {}, clear=True):
            root = pathlib.Path(dir)
            project = root / "project"
            store.FOCUSED_WORKSPACE.write_text(json.dumps({
                "workspaceId": "workspace-1",
                "path": str(project),
            }), encoding="utf-8")
            self.assertTrue(store.is_focused_workspace({"workspaceId": "workspace-1"}))
            self.assertFalse(store.is_focused_workspace({"workspaceId": "workspace-2"}))
            self.assertTrue(store.is_focused_workspace({"cwd": str(project / "subdir")}))
            self.assertFalse(store.is_focused_workspace({"cwd": str(root / "project-other")}))
            self.assertFalse(store.is_focused_workspace({}))
            store.FOCUSED_WORKSPACE.unlink()
            self.assertFalse(store.is_focused_workspace({"workspaceId": "workspace-1"}))

    def test_focused_claim_and_playback_filter(self):
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(store, "FOCUSED_WORKSPACE", pathlib.Path(dir) / ".voice-focused-workspace"), \
                mock.patch.object(store, "STATE", pathlib.Path(dir) / ".voice-state"), \
                mock.patch.object(store, "STATE_LOCK", pathlib.Path(dir) / ".voice-state.lock"), \
                mock.patch.dict(os.environ, {}, clear=True), \
                mock.patch.dict(store.DEFAULT_STATE, {"focused_workspace_only": True}):
            root = pathlib.Path(dir)
            project = root / "project"
            store.FOCUSED_WORKSPACE.write_text(json.dumps({
                "workspaceId": "workspace-1",
                "path": str(project),
            }), encoding="utf-8")
            store.save_state(dict(store.DEFAULT_STATE))
            outside = sr.claim_response({
                "source": "opencode",
                "messageID": "outside",
                "cwd": str(root / "other"),
            }, "Outside reply")
            self.assertIsNone(outside)
            self.assertEqual(store.load_state()["last_hash"], "")
            inside = sr.claim_response({
                "source": "opencode",
                "messageID": "inside",
                "cwd": str(project / "subdir"),
            }, "Inside reply")
            self.assertIsNotNone(inside)
            state = store.load_state()
            self.assertFalse(player.playback_allowed("opencode", False, state, {"cwd": str(root / "other")}))
            self.assertTrue(player.playback_allowed("opencode", False, state, {"cwd": str(project)}))

    def test_speak_history_cli_route_reads_the_requested_role(self):
        output = io.StringIO()
        with mock.patch.object(sr.sys, "argv", ["speak_response.py", "--speak-history", "assistant"]), \
                mock.patch.object(sr, "speak_last_history", return_value=(True, "Reading the last reply aloud.")) as speak, \
                mock.patch.object(sr.sys, "stdout", new=output):
            with self.assertRaises(SystemExit) as raised:
                sr.main()
        self.assertEqual(raised.exception.code, 0)
        speak.assert_called_once_with("assistant")
        self.assertEqual(output.getvalue().strip(), "Reading the last reply aloud.")

    def test_removed_saved_rate_falls_back_to_default(self):
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(store, "STATE", pathlib.Path(dir) / ".voice-state"):
            pathlib.Path(dir, ".voice-state").write_text(
                json.dumps({"enabled": True, "rate": "-40%"}), encoding="utf-8"
            )
            self.assertEqual(store.load_state()["rate"], "-5%")
            self.assertIn("+32%", store.ALLOWED_RATES)
            self.assertIn("+5%", store.ALLOWED_RATES)
            self.assertNotIn("-40%", store.ALLOWED_RATES)

    def test_playback_starts_before_synthesis_finishes(self):
        with tempfile.TemporaryDirectory() as dir:
            root = pathlib.Path(dir)
            events = []
            started = threading.Event()
            release = threading.Event()
            errors = []
            finish = threading.Event()

            class Communicate:
                def __init__(self, prose, _voice, rate=None):
                    pass

                async def stream(self):
                    yield {"type": "audio", "data": b"first"}
                    while not release.is_set():
                        await asyncio.sleep(0.01)
                    yield {"type": "audio", "data": b"second"}

            path = root / "long.txt"
            path.write_text("A long reply that streams.", encoding="utf-8")

            def run():
                try:
                    player.worker_mode(str(path), source="opencode")
                except Exception as exc:
                    errors.append(exc)

            def wrote(data):
                return any(event[0] == "write" and event[2] == data for event in events)

            with mock.patch.object(store, "HERE", root), \
                    mock.patch.object(store, "STATE", root / ".voice-state"), \
                    mock.patch.object(store, "STATE_LOCK", root / ".voice-state.lock"), \
                    mock.patch.object(store, "PLAY_LOCK", root / ".voice-play.lock"), \
                    mock.patch.object(store, "STOP_GENERATION", root / ".voice-stop-generation"), \
                    mock.patch.object(store, "PIDFILE", root / ".voice-play.pid"), \
                    mock.patch.object(player, "find_ffplay", return_value="fake-ffplay"), \
                    mock.patch.object(player.subprocess, "Popen", side_effect=process_factory(events, on_start=lambda _pid: started.set(), finish_event=finish)), \
                    mock.patch.object(player.engines, "start", fake_engine(Communicate)):
                store.save_state(dict(store.DEFAULT_STATE, voice="piper:en_US-hfc_male-medium"))
                thread = threading.Thread(target=run, daemon=True)
                thread.start()
                self.assertTrue(started.wait(timeout=2))
                deadline = time.time() + 2
                while not wrote(b"first") and time.time() < deadline:
                    time.sleep(0.01)
                self.assertTrue(wrote(b"first"))
                self.assertFalse(wrote(b"second"))
                release.set()
                deadline = time.time() + 2
                while not any(event[0] == "close" for event in events) and time.time() < deadline:
                    time.sleep(0.01)
                finish.set()
                thread.join(timeout=5)

            self.assertEqual(errors, [])
            self.assertFalse(thread.is_alive())
            self.assertTrue(wrote(b"second"))
            self.assertEqual(len([event for event in events if event[0] == "start"]), 1)
            self.assertIn(("close", 1001), events)

    def test_unused_piper_voices_are_pruned(self):
        with tempfile.TemporaryDirectory() as dir:
            voices = pathlib.Path(dir) / "voices"
            voices.mkdir()
            now = time.time()
            ages = {"current": 30, "recent": 1, "recent2": 2, "recent3": 3, "old": 9}
            for name, days in ages.items():
                for suffix in (".onnx", ".onnx.json"):
                    path = voices / f"{name}{suffix}"
                    path.write_text("x", encoding="utf-8")
                    os.utime(path, (now - days * 86400, now - days * 86400))
            (voices / "partial.onnx.part").write_text("x", encoding="utf-8")
            with mock.patch.object(engines, "piper_dir", return_value=pathlib.Path(dir)):
                removed = engines.prune_voices(keep="current")
            left = sorted(p.name for p in voices.iterdir())
            self.assertEqual(sorted(removed), ["old", "recent3"])
            expected = [f"{n}{s}" for n in ("current", "recent", "recent2") for s in (".onnx", ".onnx.json")]
            self.assertEqual(left, sorted(expected + ["partial.onnx.part"]))

    def test_cli_names_voice_and_speed_like_the_panel(self):
        import voice as cli
        self.assertEqual(cli.voice_name("piper:en_US-hfc_male-medium"), "HFC")
        self.assertEqual(cli.voice_name("piper:en_US-lessac-medium"), "Lessac")
        self.assertEqual(cli.voice_name("en-US-AndrewMultilingualNeural"), "Andrew")
        self.assertEqual(cli.speed_label("+32%"), "1.32x")
        self.assertEqual(cli.speed_label("+50%"), "1.5x")
        self.assertEqual(cli.speed_label("+100%"), "2.0x")
        self.assertEqual(cli.speed_label("-5%"), "0.95x")

    def test_test_line_is_localized(self):
        import re as _re
        import samples
        self.assertEqual(samples.test_line("piper:en_US-lessac-medium"), (
            "This is a voice test. Here's how a typical reply might sound: I've fixed the bug and "
            "added a test for it. All 42 tests pass now. One thing I couldn't check: the staging "
            "server was down. Should I deploy once it's back? End of test. If you like this voice, "
            "you're all set."
        ))
        self.assertTrue(samples.test_line("piper:fr_FR-siwis-medium").startswith("Ceci est un test"))
        self.assertTrue(samples.test_line("de-DE-ConradNeural").startswith("Dies ist ein Stimmtest"))
        self.assertTrue(samples.test_line("kokoro:ef_dora").startswith(samples.TEST_LINES["es"][:10]))
        self.assertTrue(samples.test_line("kokoro:ff_siwis").startswith("Ceci est un test"))
        with mock.patch.object(samples.local_voices, "system_voices", return_value=[("Claire", "Claire", "fr-FR")]):
            self.assertTrue(samples.test_line("system:Claire").startswith("Ceci est un test"))
        self.assertEqual(samples.test_line("xx-YY-Foo"), samples.TEST_LINES["en"])
        voices_ts = (pathlib.Path(__file__).resolve().parent.parent / "src" / "voices.ts").read_text(encoding="utf-8")
        languages = set(_re.findall(r"code: '([a-z]{2})-", voices_ts))
        self.assertTrue(languages)
        self.assertEqual(languages - set(samples.TEST_LINES), set())

    def test_slow_synthesis_buffers_enough_to_play_without_gaps(self):
        speech = engines.Speech()
        speech.expected = 10
        speech.count = 2
        speech.seconds = 8.0  # 2 of ~10 sentences: about 40 s of audio in total
        with mock.patch.object(engines.time, "monotonic", return_value=speech._started + 10.0):
            # 0.8x real time: 32 s left to make takes 40 s, so 8 s must be buffered first.
            self.assertTrue(player._needs_buffer(speech, played=0.0, ahead=0.0))
            self.assertTrue(player._needs_buffer(speech, played=0.5, ahead=0.0))
            speech.count, speech.seconds = 3, 12.0
            self.assertFalse(player._needs_buffer(speech, played=0.0, ahead=0.0))
        with mock.patch.object(engines.time, "monotonic", return_value=speech._started + 2.0):
            self.assertFalse(player._needs_buffer(speech, played=0.0, ahead=0.0))  # faster than real time
        speech.finished = True
        self.assertFalse(player._needs_buffer(speech, played=11.0, ahead=0.0))

    def test_sentence_total_is_estimated_until_synthesis_finishes(self):
        self.assertEqual(engines.estimate_sentences("One. Two! Three? Four"), 4)
        self.assertEqual(engines.estimate_sentences("v1.16.0 is out. Done."), 2)
        speech = engines.Speech()
        speech.expected, speech.count = 9, 3
        self.assertEqual(player._progress(speech, 1), {"sentence": 1, "sentences": 9, "estimated": True})
        speech.finished = True
        self.assertEqual(player._progress(speech, 3), {"sentence": 3, "sentences": 3, "estimated": False})

    def test_pause_suspends_the_player_and_resumes_at_the_same_sample(self):
        sentence = bytes(range(1, 256)) * 400  # no zero bytes, so silence is easy to tell apart
        writes = []

        class Out:
            sample_rate = 24000
            held = False

            def write(self, pcm):
                writes.append(bytes(pcm))

            def silence(self, seconds):
                writes.append(b"\0\0" * int(seconds * self.sample_rate))

            def suspend(self):
                writes.append("suspend")
                self.held = True

            def resume(self, clip=None):
                if self.held:
                    writes.append("resume")
                    self.held = False
                return True

            def discard(self):
                pass

        class Clip:
            def live(self, state=None):
                return True

            def current(self):
                return True

        # Paused after the second block, for three checks, then resumed.
        answers = iter([None, os.getpid(), os.getpid(), os.getpid()])
        reports = []
        with mock.patch.object(store, "load_state", return_value={"rate": "+0%", "volume": 100}), \
                mock.patch.object(store, "paused_pid", side_effect=lambda: next(answers, None)), \
                mock.patch.object(player, "_render", side_effect=lambda _f, pcm, *_a: pcm):
            reason = player._speak_sentence(Out(), None, Clip(), sentence, "+0%", reports.append)
        self.assertIsNone(reason)
        speech = b"".join(w for w in writes if isinstance(w, bytes) and w.strip(b"\0"))
        self.assertEqual(speech, sentence)
        # The player is suspended at once, waits out three checks, then resumes, all between
        # the second and third blocks: nothing is skipped or repeated.
        self.assertEqual(writes[2], "suspend")
        self.assertEqual(writes[6], "resume")
        self.assertTrue(all(isinstance(w, bytes) and not w.strip(b"\0") for w in writes[3:6]))
        self.assertEqual(reports, [True, False])

    def test_stop_and_new_reads_clear_pause(self):
        with tempfile.TemporaryDirectory() as dir:
            root = pathlib.Path(dir)
            with mock.patch.object(store, "HERE", root), \
                    mock.patch.object(store, "PAUSE", root / ".voice-pause"), \
                    mock.patch.object(store, "STATE", root / ".voice-state"), \
                    mock.patch.object(store, "STATE_LOCK", root / ".voice-state.lock"), \
                    mock.patch.object(store, "STOP_GENERATION", root / ".voice-stop-generation"), \
                    mock.patch.object(store, "PIDFILE", root / ".voice-play.pid"):
                store.set_paused(4242)
                self.assertEqual(store.paused_pid(), 4242)
                player.stop_previous("test")
                self.assertIsNone(store.paused_pid())
                store.set_paused(4242)
                with mock.patch.object(player.subprocess, "Popen"):
                    player.spawn_worker("Hello", source="manual")
                self.assertEqual(store.paused_pid(), 4242)  # spawning alone never resumes a paused read
                with mock.patch.object(player.subprocess, "Popen"):
                    self.assertTrue(sr.speak_manual("Hello"))  # a new read skips it instead
                self.assertIsNone(store.paused_pid())
                self.assertEqual(store.skipped_pid(), 4242)
                store.write_status("playback", {"phase": "playing"})
                self.assertTrue(player.pause())
                self.assertEqual(store.paused_pid(), os.getpid())
                self.assertTrue(player.resume())
                self.assertIsNone(store.paused_pid())
                store.clear_status("playback")
                self.assertFalse(player.pause())

    def test_live_rate_change_rerenders_the_rest_of_the_sentence_from_the_exact_sample(self):
        store._playback_log().unlink(missing_ok=True)
        sentence = bytes(range(256)) * 375  # 96,000 bytes: two seconds at 24 kHz
        with tempfile.TemporaryDirectory() as dir:
            root = pathlib.Path(dir)
            events = []
            renders = []
            errors = []

            class Communicate:
                def __init__(self, *_args, **_kwargs):
                    pass

                async def stream(self):
                    yield {"type": "audio", "data": sentence}

            def render(_ffmpeg, pcm, _rate, tempo, volume):
                renders.append((pcm, tempo, volume))
                if len(renders) == 1:
                    store.update_state({"rate": "+50%"})  # changed while the first block plays
                return pcm

            path = root / "live.txt"
            path.write_text("Live speed change reply", encoding="utf-8")

            def run():
                try:
                    player.worker_mode(str(path), source="opencode")
                except Exception as exc:
                    errors.append(exc)

            with mock.patch.object(store, "HERE", root), \
                    mock.patch.object(store, "STATE", root / ".voice-state"), \
                    mock.patch.object(store, "STATE_LOCK", root / ".voice-state.lock"), \
                    mock.patch.object(store, "PLAY_LOCK", root / ".voice-play.lock"), \
                    mock.patch.object(store, "STOP_GENERATION", root / ".voice-stop-generation"), \
                    mock.patch.object(store, "PIDFILE", root / ".voice-play.pid"), \
                    mock.patch.object(player, "find_ffplay", return_value="fake-ffplay"), \
                    mock.patch.object(player, "_render", side_effect=render), \
                    mock.patch.object(player.subprocess, "Popen", side_effect=process_factory(events)), \
                    mock.patch.object(player.engines, "start", fake_engine(Communicate)):
                store.save_state(dict(store.DEFAULT_STATE, voice="piper:en_US-hfc_male-medium", rate="-25%"))
                thread = threading.Thread(target=run, daemon=True)
                thread.start()
                thread.join(timeout=10)

            self.assertEqual(errors, [])
            self.assertFalse(thread.is_alive())
            self.assertEqual(len(renders), 2)
            self.assertEqual(renders[0][1], 1.0)
            self.assertEqual(renders[1][1], 2.0)
            # The rest starts exactly where the written audio ended: nothing skipped or repeated.
            written = b"".join(e[2] for e in events if e[0] == "write" and any(e[2]))
            used = len(sentence) - len(renders[1][0])
            self.assertEqual(sentence[:used] + renders[1][0], sentence)
            self.assertEqual(written, sentence[:used] + renders[1][0])
            self.assertEqual(len([e for e in events if e[0] == "start"]), 1)  # one ffplay throughout
            log = store._playback_log().read_text(encoding="utf-8")
            self.assertIn("speed x1.00 -> x2.00", log)
            self.assertIn("end opencode after", log)

    def test_silence_keeps_ffplay_fed_while_the_next_sentence_is_not_ready(self):
        with tempfile.TemporaryDirectory() as dir:
            root = pathlib.Path(dir)
            events = []
            errors = []

            class Communicate:
                def __init__(self, *_args, **_kwargs):
                    pass

                async def stream(self):
                    yield {"type": "audio", "data": b"\x01\x02" * 2400}  # 0.1 s
                    await asyncio.sleep(1.0)  # Edge is slow: the next sentence comes late
                    yield {"type": "audio", "data": b"\x03\x04" * 2400}

            path = root / "slow.txt"
            path.write_text("Slow reply", encoding="utf-8")

            def run():
                try:
                    player.worker_mode(str(path), source="opencode")
                except Exception as exc:
                    errors.append(exc)

            with mock.patch.object(store, "HERE", root), \
                    mock.patch.object(store, "STATE", root / ".voice-state"), \
                    mock.patch.object(store, "STATE_LOCK", root / ".voice-state.lock"), \
                    mock.patch.object(store, "PLAY_LOCK", root / ".voice-play.lock"), \
                    mock.patch.object(store, "STOP_GENERATION", root / ".voice-stop-generation"), \
                    mock.patch.object(store, "PIDFILE", root / ".voice-play.pid"), \
                    mock.patch.object(player, "find_ffplay", return_value="fake-ffplay"), \
                    mock.patch.object(player.subprocess, "Popen", side_effect=process_factory(events)), \
                    mock.patch.object(player.engines, "start", fake_engine(Communicate)):
                store.save_state(dict(store.DEFAULT_STATE, voice="piper:en_US-hfc_male-medium"))
                thread = threading.Thread(target=run, daemon=True)
                thread.start()
                thread.join(timeout=10)

            self.assertEqual(errors, [])
            writes = [e[2] for e in events if e[0] == "write"]
            first = writes.index(b"\x01\x02" * 2400)
            second = writes.index(b"\x03\x04" * 2400)
            gap = writes[first + 1:second]
            self.assertTrue(gap and all(not any(w) for w in gap))  # only silence in between
            self.assertGreaterEqual(sum(len(w) for w in gap) / 2 / 24_000, 0.5)

    def test_edge_sentences_always_add_up_to_the_whole_audio(self):
        pcm = bytes(range(256)) * 400
        pieces = engines._split(pcm, [0.0, 0.5, 1.0, 99.0])
        self.assertEqual(b"".join(pieces), pcm)
        self.assertEqual(len(pieces[0]), engines._offset_bytes(0.5))

    def test_edge_failure_falls_back_to_a_local_voice_for_the_language(self):
        self.assertEqual(engines.fallback_voice("fr-FR-DeniseNeural"), "piper:fr_FR-siwis-medium")
        self.assertEqual(engines.fallback_voice("en-US-AndrewMultilingualNeural"), "piper:en_US-hfc_male-medium")
        self.assertEqual(engines.fallback_voice("xx-XX-Unknown"), "piper:en_US-hfc_male-medium")
        self.assertEqual(store.DEFAULT_VOICE, "neutts:mike")

    def test_render_without_ffmpeg_plays_the_audio_unchanged(self):
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(store, "_error_log", lambda: pathlib.Path(dir) / "err.log"):
            self.assertEqual(player._render("", b"\x01\x02", 24_000, 1.5, 100), b"\x01\x02")
            self.assertEqual(player._render("", b"\x01\x02", 24_000, 1.0, 100), b"\x01\x02")
    def test_logs_keep_failures_and_record_stop_reasons(self):
        with tempfile.TemporaryDirectory() as dir:
            root = pathlib.Path(dir)
            with mock.patch.object(store, "STATE_LOCK", root / ".voice-state.lock"), \
                    mock.patch.object(store, "STOP_GENERATION", root / ".voice-stop-generation"), \
                    mock.patch.object(store, "PIDFILE", root / ".voice-play.pid"):
                store.log_error("Speech synthesis failed", TimeoutError())
                player.stop_previous("panel Stop button")
            self.assertIn("Speech synthesis failed: TimeoutError", store._error_log().read_text(encoding="utf-8"))
            log = store._playback_log().read_text(encoding="utf-8")
            self.assertIn("stop (panel Stop button): nothing was playing", log)

    def test_log_trimming_never_keeps_a_cut_off_line(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = pathlib.Path(tmp) / "x.log"
            for n in range(30):
                store._append_log(log, f"line {n}", 200)
            lines = log.read_text(encoding="utf-8").splitlines()
            self.assertLessEqual(len(log.read_text(encoding="utf-8")), 200)
            self.assertTrue(lines and all("] line " in line for line in lines))
            self.assertTrue(lines[-1].endswith("line 29"))

    def test_rate_multiplier_and_atempo_chain(self):
        self.assertAlmostEqual(player.rate_multiplier("-5%"), 0.95)
        self.assertEqual(player.rate_multiplier("+0%"), 1.0)
        self.assertEqual(player.atempo_filters(player.rate_multiplier("+0%")), [])
        self.assertEqual(store.ALLOWED_RATES.count("+0%"), 1)
        self.assertAlmostEqual(player.rate_multiplier("+32%"), 1.32)
        self.assertAlmostEqual(player.rate_multiplier("+153%"), 2.53)
        self.assertEqual(player.atempo_filters(1.0), [])
        self.assertEqual(player.atempo_filters(1.5), ["atempo=1.50000"])
        chain = player.atempo_filters(0.294)
        self.assertEqual(chain, ["atempo=0.5", "atempo=0.58800"])

    def test_markdown_is_reduced_to_speakable_prose(self):
        prose = transcripts.to_prose("# Result\n\nRead [the docs](https://example.com).\n```py\nhidden()\n```")
        self.assertEqual(prose, "Result\nRead the docs.\n" + transcripts.CODE_MENTION)
        kept = transcripts.to_prose("```py\nprint('hi')\n```", keep_code=True)
        self.assertIn("print('hi')", kept)

    def test_history_skips_harness_notices_and_keeps_the_folder(self):
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(store, "HERE", pathlib.Path(dir)), \
                mock.patch.object(store, "HISTORY", pathlib.Path(dir) / ".voice-history.json"), \
                mock.patch.object(store, "STATE", pathlib.Path(dir) / ".voice-state"), \
                mock.patch.object(store, "STATE_LOCK", pathlib.Path(dir) / ".voice-state.lock"):
            notice = '<background-result kind="shell" id="sh_1" state="completed">done</background-result>'
            store.record_history(notice, "Posted 98 pages.", source="opencode", session_id="s1", cwd="/w")
            entries = store.load_history()
            self.assertEqual([entry["role"] for entry in entries], ["assistant"])
            self.assertEqual(entries[0]["cwd"], "/w")
            self.assertTrue(store.is_machine_text("<task-notification>x</task-notification>"))
            self.assertFalse(store.is_machine_text("<3 thanks, a < b is fine"))
            self.assertTrue(store.is_machine_text("Base directory for this skill: /x/brainstorming\n# Brainstorming"))
            self.assertFalse(store.is_machine_text("Use <b> tags? no"))  # starts with text

    def test_history_records_deduplicates_and_replays_entries(self):
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(store, "HERE", pathlib.Path(dir)), \
                mock.patch.object(store, "HISTORY", pathlib.Path(dir) / ".voice-history.json"), \
                mock.patch.object(store, "STATE", pathlib.Path(dir) / ".voice-state"), \
                mock.patch.object(store, "STATE_LOCK", pathlib.Path(dir) / ".voice-state.lock"):
            store.record_history("First prompt", "First reply", source="opencode", session_id="s1")
            store.record_history("First prompt", "First reply", source="opencode", session_id="s1")
            store.record_history("Second prompt", "Second reply", source="claude", session_id="s2")
            entries = store.load_history()
            self.assertEqual([entry["role"] for entry in entries], ["user", "assistant", "user", "assistant"])
            self.assertEqual(entries[0]["text"], "First prompt")
            self.assertEqual(entries[-1]["text"], "Second reply")

            with mock.patch.object(player, "spawn_worker") as spawn, \
                    mock.patch.object(player, "skip") as stop:
                ok, message = sr.speak_history_entry(entries[0]["id"])
                stop.assert_called_once()
                self.assertTrue(ok)
                self.assertIn("selected message", message)
                spawn.assert_called_once()
                args, kwargs = spawn.call_args
                self.assertEqual(args[0], "First prompt")
                self.assertEqual(kwargs["source"], "manual")

            with mock.patch.object(player, "spawn_worker") as spawn, \
                    mock.patch.object(player, "stop_previous"):
                ok, _ = sr.speak_last_history("user")
                self.assertTrue(ok)
                self.assertEqual(spawn.call_args.args[0], "Second prompt")

            ok, message = sr.speak_history_entry("missing")
            self.assertFalse(ok)
            self.assertIn("not found", message)

    def test_manual_read_replaces_current_playback_instead_of_queueing(self):
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(store, "STATE_LOCK", pathlib.Path(dir) / ".voice-state.lock"), \
                mock.patch.object(store, "STOP_GENERATION", pathlib.Path(dir) / ".voice-stop-generation"), \
                mock.patch.object(store, "PIDFILE", pathlib.Path(dir) / ".voice-play.pid"), \
                mock.patch.object(player, "spawn_worker") as spawn:
            with mock.patch.object(store, "HERE", pathlib.Path(dir)), mock.patch.object(player, "skip") as skip:
                self.assertTrue(sr.speak_manual("Read this again."))
            skip.assert_called_once()  # the current read ends at once; waiting replies stay queued
            queue_id = spawn.call_args.kwargs["queue_id"]
            with mock.patch.object(store, "HERE", pathlib.Path(dir)):
                self.assertEqual([(e["id"], e["front"]) for e in playqueue.entries()], [(queue_id, True)])

    def test_selection_reads_platform_clipboard_and_manual_bypasses_muting(self):
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(store, "HERE", pathlib.Path(dir)), \
                mock.patch.object(store, "STATE", pathlib.Path(dir) / ".voice-state"), \
                mock.patch.object(store, "STATE_LOCK", pathlib.Path(dir) / ".voice-state.lock"), \
                mock.patch.dict(store.DEFAULT_STATE, {"enabled": False, "mute_background": True, "focused_workspace_only": True}):
            store.save_state(dict(store.DEFAULT_STATE, enabled=False))
            with mock.patch.object(sr.sys, "platform", "darwin"), \
                    mock.patch.object(sr, "_capture_command", return_value="Selected words\n") as capture:
                self.assertEqual(sr.read_clipboard_text(), "Selected words\n")
                capture.assert_called_with(["pbpaste"])
            with mock.patch.object(sr.sys, "platform", "linux"), \
                    mock.patch.object(sr, "_capture_command", side_effect=["", "primary words"]) as capture:
                self.assertEqual(sr.read_clipboard_text(), "primary words")
                self.assertEqual(capture.call_args_list[0].args[0], ["wl-paste", "--primary", "--no-newline"])
                self.assertEqual(capture.call_args_list[1].args[0], ["xclip", "-selection", "primary", "-o"])
            with mock.patch.object(sr, "read_clipboard_text", return_value="Selected words"), \
                    mock.patch.object(player, "stop_previous"), \
                    mock.patch.object(player, "spawn_worker") as spawn:
                ok, message = sr.speak_selection()
                self.assertTrue(ok)
                self.assertIn("selected text", message)
                self.assertEqual(spawn.call_args.args[0], "Selected words")
                self.assertEqual(spawn.call_args.kwargs["source"], "selection")
            with mock.patch.object(sr, "read_clipboard_text", return_value="  "):
                ok, message = sr.speak_selection()
                self.assertFalse(ok)
                self.assertIn("No selected text", message)
            # Toggle: the same selection pauses, then resumes; a new selection starts reading.
            digest = player.text_digest("Selected  words")
            with mock.patch.object(store, "read_status", return_value={
                        "source": "selection", "phase": "playing", "pid": 42, "digest": digest}), \
                    mock.patch.object(store, "set_paused") as set_paused, \
                    mock.patch.object(player, "spawn_worker") as spawn:
                with mock.patch.object(sr, "read_clipboard_text", return_value="Selected words"), \
                        mock.patch.object(store, "paused_pid", return_value=None):
                    self.assertEqual(sr.speak_selection(toggle=True), (True, "Paused."))
                    set_paused.assert_called_with(42)
                with mock.patch.object(sr, "read_clipboard_text", return_value="Selected words"), \
                        mock.patch.object(store, "paused_pid", return_value=42):
                    self.assertEqual(sr.speak_selection(toggle=True), (True, "Resumed."))
                    set_paused.assert_called_with(None)
                spawn.assert_not_called()
                with mock.patch.object(sr, "read_clipboard_text", return_value="Other words"), \
                        mock.patch.object(player, "stop_previous"):
                    ok, _ = sr.speak_selection(toggle=True)
                    self.assertTrue(ok)
                    self.assertEqual(spawn.call_args.args[0], "Other words")
            state = store.load_state()
            self.assertTrue(player.playback_allowed("selection", False, state, {}))
            self.assertTrue(player.playback_allowed("manual", False, state, {}))
            self.assertFalse(player.playback_allowed("opencode", False, state, {"cwd": "/outside"}))

    def test_hook_records_history_even_when_readback_is_muted(self):
        with tempfile.TemporaryDirectory() as dir:
            root = pathlib.Path(dir)
            payload = json.dumps({
                "hook_event_name": "Stop",
                "source": "claude",
                "sessionID": "session-1",
                "last_assistant_message": "Reply captured for replay.",
                "lastUserInput": "Prompt captured too.",
                "background": True,
            })
            with mock.patch.object(store, "HERE", root), \
                    mock.patch.object(store, "HISTORY", root / ".voice-history.json"), \
                    mock.patch.object(store, "STATE", root / ".voice-state"), \
                    mock.patch.object(store, "STATE_LOCK", root / ".voice-state.lock"), \
                    mock.patch.object(player, "spawn_worker") as spawn, \
                    mock.patch.object(sr.sys, "stdin", new=io.StringIO(payload)):
                store.save_state(dict(store.DEFAULT_STATE, last_hash="unchanged"))
                sr.hook_mode()
                entries = store.load_history()
            spawn.assert_not_called()
            self.assertEqual([entry["role"] for entry in entries], ["user", "assistant"])
            self.assertEqual(entries[0]["text"], "Prompt captured too.")
            self.assertEqual(entries[1]["text"], "Reply captured for replay.")


if __name__ == "__main__":
    unittest.main()
