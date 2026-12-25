#!/usr/bin/env python3
"""AgentVoice entry point: reads agent replies aloud with Piper or Edge TTS, played by ffplay.

Supports Stop hooks from Claude Code, Antigravity (AGY in Orca) and Codex, plus direct
reply payloads from the bundled OpenCode 1/2 plugin. Code lives in store.py (state,
locks, history), transcripts.py (transcript parsing), engines.py (speech synthesis) and
player.py (playback).

Modes:
  (no args)              Stop-hook mode. Reads hook JSON from stdin, records the reply in
                         history and queues a detached worker to play it. Never blocks and
                         always exits 0. Emits {"decision":""} for Antigravity hooks.
  --worker FILE          Wait for the playback queue, then speak FILE (used internally).
  --write-state          Merge a JSON settings patch from stdin into .voice-state.
  --toggle-state         Toggle a boolean from stdin ({"key": ...}) and print the state.
  --stop                 Cancel current playback and queued replies; prints stopped|idle.
  --speak-entry ID       Replay one history entry (--start N begins at sentence N).
  --skip                 End the current read; the next queued reply starts.
  --play-queued ID       Read one waiting (or held) reply now, ending the current read.
  --hold-queue           Keep the waiting replies, but start none of them without being asked.
  --quiet MODE           Quiet mode for calls: 30 or 60 (minutes), on or off. Ends the current
                         read and holds the waiting replies.
  --clear-queue          Drop the replies waiting in the queue.
  --transcript ID        Print the sentence rows a replay of that entry would show, as JSON.
  --speak-history ROLE   Replay the latest "user" prompt or "assistant" reply.
  --speak-selection      Read the clipboard (or primary selection) aloud.
  --speak-text           Read clean text from stdin as is (no cleanup, no history).
  --sync-workspaces      Take Orca's workspaces and the automatic voices from stdin (JSON) and
                         print the workspace voices still to download: {"missing": [...]}.
  --workspace-voice      Save one workspace's voice from stdin: {"path", "voice"}.
  --prepare-voice ID     Install and download one local voice, like --prepare.
  --prepare              Install Piper and the selected local voice now, so the first read
                         does not wait for the download. Does nothing for online voices.
  --warm-neutts          Load the "Keep NeuTTS warm" helper now, when the voice is a NeuTTS one.
  --stop-neutts-daemon   Stop that helper (the setting was turned off, or before uninstalling).
"""
import argparse
import hashlib
import json
import os
import pathlib
import re
import subprocess
import sys
import time
import uuid

import engines
import player
import playqueue
import store
import transcripts
import workspace_voices

def response_hash(prose, message_id=""):
    """Deduplicate repeated hook deliveries without suppressing later identical replies."""
    identity = str(message_id or "")
    return hashlib.sha1((identity + "\0" + prose).encode("utf-8")).hexdigest()


def _capture_command(command, timeout=3):
    try:
        return subprocess.check_output(
            command,
            stderr=subprocess.DEVNULL,
            stdin=subprocess.DEVNULL,
            timeout=timeout,
        ).decode("utf-8", "replace")
    except Exception:
        return ""


def read_clipboard_text():
    """Read selected/clipboard text with the platform's native clipboard tool."""
    if sys.platform == "darwin":
        return _capture_command(["pbpaste"])
    if os.name == "nt":
        for shell in ("powershell", "pwsh"):
            text = _capture_command([shell, "-NoProfile", "-Command", "Get-Clipboard -Raw"])
            if text.strip():
                return text
        return ""
    # Linux/BSD: prefer the X11/Wayland primary selection, then the clipboard.
    candidates = (
        ["wl-paste", "--primary", "--no-newline"],
        ["xclip", "-selection", "primary", "-o"],
        ["xsel", "--primary", "--output"],
        ["wl-paste", "--no-newline"],
        ["xclip", "-selection", "clipboard", "-o"],
        ["xsel", "--clipboard", "--output"],
    )
    for command in candidates:
        text = _capture_command(command)
        if text.strip():
            return text
    return ""


def _cleaned(prose, keep_code=False):
    """Spoken text for `prose`, with the user's "Read links and IDs" choice applied."""
    state = store.load_state()
    return transcripts.to_prose(str(prose or ""), keep_code=keep_code,
                                read_links=bool(state.get("read_links_and_ids", False)),
                                read_tables=bool(state.get("read_tables", False)),
                                read_technical=bool(state.get("read_technical_output", False)))


def speak_manual(prose, source="manual", entry="", clean=True, label="", start=1, cwd=""):
    """Queue an explicitly requested clip, bypassing automatic mute/focus rules.

    `clean=False` speaks text that is already clean (voice.speakText) exactly as given. `cwd` is
    the folder a History entry came from, for its workspace's voice."""
    text = _cleaned(prose, keep_code=source == "selection") if clean else str(prose or "").strip()
    if len(text.strip()) < 1:
        return False
    # An explicit request replaces what is playing (or paused) at once; replies waiting in the
    # queue stay and follow it.
    queue_id = uuid.uuid4().hex[:12]
    private = not store.load_state().get("record_history", True)
    playqueue.add(queue_id, preview="" if private else " ".join(text.split())[:90], front=True)
    player.skip(f"new {source} read")
    player.spawn_worker(text, source=source, generation=store.read_stop_generation(), entry=entry, label=label,
                        start=start, queue_id=queue_id, cwd=cwd)
    return True


def speak_text(text, label=""):
    """voice.speakText: read clean text through the normal player. Never touches history."""
    if not speak_manual(text, source="text", clean=False, label=str(label or "")[:80]):
        return False, "Nothing to read."
    return True, "Reading."


def _history_entry(entry_id):
    return next((item for item in reversed(store.load_history()) if item.get("id") == entry_id), None)


def _spoken_lines(text):
    """The transcript rows the player publishes for `text`: same cleanup, same split."""
    return engines.sentences(str(text or "").strip())


def entry_transcript(entry_id):
    """voice.transcript: the rows a read of this entry would show, without reading it."""
    entry = _history_entry(entry_id)
    if entry is None:
        return {"ok": False, "message": "Message not found in readback history.", "lines": []}
    lines = _spoken_lines(_cleaned(entry.get("text", "")))
    if not lines:
        return {"ok": False, "message": "That message has no speakable text.", "lines": []}
    return {"ok": True, "message": f"{len(lines)} sentences.", "lines": lines}


def speak_history_entry(entry_id, start=1):
    entry = _history_entry(entry_id)
    if entry is None:
        return False, "Message not found in readback history."
    text = _cleaned(entry.get("text", ""))
    count = len(_spoken_lines(text))
    start = min(max(1, int(start or 1)), max(1, count))
    if not count or not speak_manual(text, source="manual", entry=entry_id, clean=False, start=start,
                                         cwd=str(entry.get("cwd") or "")):
        return False, "That message has no speakable text."
    return True, "Reading the selected message aloud." if start == 1 else f"Reading from sentence {start}."


def play_queued(queue_id):
    """voice.playQueued: the user picked a reply in Up next."""
    if not playqueue.play(queue_id):
        return False, "That reply is no longer waiting."
    player.skip("another queued reply was picked")
    return True, "Reading the selected reply aloud."


def speak_last_history(role):
    entry = next((item for item in reversed(store.load_history()) if item.get("role") == role), None)
    if entry is None:
        return False, f"No recent {'prompt' if role == 'user' else 'reply'} to read."
    if not speak_manual(entry.get("text", ""), source="manual", entry=entry.get("id", ""),
                        cwd=str(entry.get("cwd") or "")):
        return False, "That message has no speakable text."
    return True, f"Reading the last {'prompt' if role == 'user' else 'reply'} aloud."


def speak_selection(toggle=False):
    """Read the clipboard. With `toggle`, the same text already being read pauses or resumes
    instead of starting over; different text starts reading at once."""
    text = read_clipboard_text()
    if not text.strip():
        return False, "No selected text found. Select some text, copy it, then try again."
    if toggle:
        status = store.read_status("playback")
        if (status.get("source") == "selection" and status.get("phase") in ("loading", "playing")
                and status.get("digest") == player.text_digest(_cleaned(text, keep_code=True))):
            if store.paused_pid() is not None:
                player.resume()
                return True, "Resumed."
            player.pause()
            return True, "Paused."
    if not speak_manual(text, source="selection"):
        return False, "The selected text is empty after cleanup."
    return True, "Reading the selected text aloud."


def write_state_mode():
    """Apply an Orca worker settings patch without overwriting a newer reply hash."""
    data = json.loads(sys.stdin.read())
    if not isinstance(data, dict):
        raise ValueError("State payload must be a JSON object")
    data.pop("last_hash", None)
    store.update_state(data)


def _missing_voices():
    """Workspace voices that must be downloaded before they can read."""
    voices = workspace_voices.assigned(store.load_state())
    return [v for v in voices if v.startswith(("piper:", "kokoro:", "neutts:")) and not engines.available(v)]


def sync_workspaces_mode():
    data = json.loads(sys.stdin.read())
    workspace_voices.sync(data.get("roots"), data.get("pool"), data.get("seen") or ())
    print(json.dumps({"missing": _missing_voices()}))


def workspace_voice_mode():
    data = json.loads(sys.stdin.read())
    ok = workspace_voices.choose(str(data.get("path") or ""), str(data.get("voice") or "auto"))
    print(json.dumps({"ok": ok, "missing": _missing_voices()}))


def toggle_state_mode():
    """Toggle a boolean under the same lock used by CLI and reply hooks."""
    data = json.loads(sys.stdin.read())
    key = data.get("key") if isinstance(data, dict) else None
    if key not in ("enabled", "opencode_integration", "mute_background"):
        raise ValueError("Unsupported boolean state key")
    state = store.toggle_state(key)
    sys.stdout.write(json.dumps(state))


def claim_response(data, prose, background=None):
    """Atomically accept a reply for playback.

    Returns the playback generation captured under the same lock Stop uses (so a Stop
    pressed later cancels it), or None when the reply must be skipped.
    """
    if background is None:
        background = transcripts.is_background_run(data)
    with store.state_lock():
        state = store.load_state()
        if not player.playback_allowed(str(data.get("source") or ""), background, state, data):
            return None
        h = response_hash(prose, data.get("messageID") or data.get("message_id"))
        if h == state.get("last_hash"):
            return None
        state["last_hash"] = h
        store.save_state(state)
        return store.read_stop_generation()


def _is_antigravity(data):
    return any(key in data for key in ("transcriptPath", "hookEventName", "terminationReason", "conversationId"))


def _reply_and_prompt(data, is_agy):
    """The raw reply text and the user prompt that led to it."""
    user_text = str(data.get("lastUserInput") or data.get("last_user_input") or "").strip()
    if is_agy:
        reason = str(data.get("terminationReason") or "")
        if reason and reason not in ("NO_TOOL_CALL", "TERMINAL_STEP_TYPE"):
            return "", user_text
        tp = data.get("transcriptPath")
        return (transcripts.last_agy_text(tp) if tp and os.path.exists(tp) else ""), user_text
    reply = data.get("last_assistant_message")
    reply = reply.strip() if isinstance(reply, str) else ""
    tp = data.get("transcript_path") or data.get("agent_transcript_path")
    if tp and os.path.exists(tp):
        if not reply:
            reply = transcripts.last_claude_text(tp) or transcripts.last_codex_text(tp)
        if not user_text:
            user_text = transcripts.last_user_text(tp)
    return reply, user_text


SHORT_WINDOW = 60  # seconds: a short reply ("Done.") may honestly come twice after a minute
LONG_WINDOW = 30 * 60  # a long reply is one turn for half an hour, however long it plays
LONG_REPLY = 120  # normalized characters from which head and tail identify a turn
EDGE = 120  # characters hashed at each end


def _fingerprint(prose):
    """Hashes that identify a turn whichever way it arrived. The hook may carry only the final
    text while Orca's chat carries earlier notes too, and markup or spacing can differ, so the
    text is reduced to lowercase letters and digits, and its first and last EDGE characters are
    hashed as well. Only hashes are kept: no reply text is stored."""
    norm = re.sub(r"[^0-9a-z]+", "", str(prose or "").lower())
    head = response_hash(norm[:EDGE]) if len(norm) >= LONG_REPLY else ""
    tail = response_hash(norm[-EDGE:]) if len(norm) >= LONG_REPLY else ""
    return response_hash(norm), head, tail, len(norm) >= LONG_REPLY


def _same_turn(row, digest, head, tail):
    if row["hash"] == digest:
        return True
    return bool(head) and (row.get("head") == head or row.get("tail") == tail)


def duplicate_delivery(data, prose):
    """True when this turn was already delivered: by the agent's Stop hook and Orca's chat
    poller (in either order, with different text), by a repeated hook, or again after the
    first reading ended. One turn is read once."""
    now = time.time()
    cli = bool(data.get("orcaCapture"))
    digest, head, tail, long = _fingerprint(prose)
    identity = response_hash(str(data.get("messageID", ""))) if cli else ""
    cwd = os.path.normcase(os.path.realpath(data["cwd"])) if data.get("cwd") else ""
    where = response_hash(cwd) if cwd else ""
    # The hook runs in the agent's folder, the poller names the workspace: one may hold the other.
    around = [response_hash(str(folder)) for folder in [pathlib.Path(cwd), *pathlib.Path(cwd).parents][:8]] if cwd else []

    def near(row):
        return not row["cwd"] or not where or row["cwd"] in around or where in row.get("up", [])

    with store.state_lock():
        state = store.load_state()
        recent = [row for row in state.get("recent_deliveries", [])
                  if now - row["time"] < (LONG_WINDOW if row.get("long") else SHORT_WINDOW)]
        duplicate = cli and any(row["id"] == identity for row in recent)
        other = None
        if not duplicate:
            for row in reversed(recent):
                if not _same_turn(row, digest, head, tail):
                    continue
                if long:
                    duplicate = True  # a long reply is never read twice, whichever path repeats it
                elif bool(row["id"]) != cli and not row.get("paired") and near(row):
                    other = row
                elif not cli and not row["id"] and row["cwd"] == where:
                    duplicate = True  # the same hook firing twice for one turn
                if duplicate or other:
                    break
        if other:
            other["paired"] = True
            duplicate = True
        recent.append({"time": now, "hash": digest, "head": head, "tail": tail, "long": long,
                       "cwd": where, "up": around, "id": identity, "paired": bool(other)})
        state["recent_deliveries"] = recent[-64:]
        store.save_state(state)
        return duplicate


def hook_mode():
    try:
        raw_in = sys.stdin.read()
        data = json.loads(raw_in) if raw_in.strip() else {}
    except ValueError:
        data = {}
    if not isinstance(data, dict):
        data = {}
    is_agy = _is_antigravity(data)
    try:
        reply, user_text = _reply_and_prompt(data, is_agy)
        reply = reply.strip()
        if not reply or reply == "NO_REPLY" or reply.startswith("NO_REPLY\n"):
            return
        prose = _cleaned(reply)
        if duplicate_delivery(data, prose or reply):
            return
        # Recorded before the mute checks on purpose: muted and background replies can
        # still be replayed from the panel.
        entry_id = store.record_history(
            user_text=user_text,
            assistant_text=reply,
            source=str(data.get("source") or ""),
            session_id=str(data.get("sessionID") or data.get("session_id") or data.get("conversationId") or ""),
            cwd=str(data.get("cwd") or os.getcwd()),
        )
        if (len(prose) < 2 or transcripts.is_bot_turn(data)
                or (transcripts.is_bot_message(user_text) and not transcripts.is_worker_done_message(user_text))
                or transcripts.is_bot_message(reply)):
            return  # nothing left to say, or a message between bots: kept in history, never read
        if not data.get("lastUserInput") and user_text:
            data["lastUserInput"] = user_text  # lets is_background_run see dispatch prompts
        background = transcripts.is_background_run(data)
        generation = claim_response(data, prose, background)
        if generation is None:
            return
        # A new reply never interrupts what is playing: it waits its turn in the queue. A newer
        # turn of the same session replaces that session's reply still waiting.
        cwd = str(data.get("cwd") or "")
        workspace = str(data.get("workspace") or "") or (os.path.basename(cwd.rstrip("/\\")) if cwd else "")
        agent = str(data.get("agent") or "")
        session = str(data.get("sessionID") or data.get("session_id") or data.get("conversationId") or "")
        queue_id = uuid.uuid4().hex[:12]
        private = not store.load_state().get("record_history", True)
        playqueue.add(queue_id, session=session, workspace=workspace, agent=agent,
                      preview="" if private else " ".join(prose.split())[:90])
        player.spawn_worker(
            prose,
            source=str(data.get("source") or "hook"),
            background=background,
            generation=generation,
            cwd=cwd,
            workspaceId=str(
                data.get("workspaceId") or data.get("worktreeId") or os.environ.get("ORCA_WORKTREE_ID") or ""
            ),
            queue_id=queue_id,
            workspace=workspace,
            agent=agent,
            entry=entry_id or "",
        )
    finally:
        if is_agy:
            try:
                sys.stdout.write('{"decision":""}\n')
                sys.stdout.flush()
            except OSError:
                pass


def _parser():
    parser = argparse.ArgumentParser(add_help=False)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--worker", metavar="FILE")
    mode.add_argument("--write-state", action="store_true")
    mode.add_argument("--toggle-state", action="store_true")
    mode.add_argument("--stop", action="store_true")
    mode.add_argument("--speak-entry", metavar="ID")
    mode.add_argument("--transcript", metavar="ID")
    mode.add_argument("--skip", action="store_true")
    mode.add_argument("--play-queued", metavar="ID")
    mode.add_argument("--hold-queue", action="store_true")
    mode.add_argument("--clear-queue", action="store_true")
    mode.add_argument("--quiet", choices=("30", "60", "on", "off"))
    mode.add_argument("--sync-workspaces", action="store_true")
    mode.add_argument("--workspace-voice", action="store_true")
    mode.add_argument("--prepare-voice", metavar="ID")
    mode.add_argument("--stop-neutts-daemon", action="store_true")
    mode.add_argument("--warm-neutts", action="store_true")
    mode.add_argument("--speak-history", choices=("user", "assistant"))
    mode.add_argument("--speak-selection", action="store_true")
    parser.add_argument("--toggle", action="store_true", help="With --speak-selection: pause/resume the same text")
    mode.add_argument("--speak-text", action="store_true")
    mode.add_argument("--prepare", action="store_true")
    mode.add_argument("--capture", action="store_true")
    mode.add_argument("--voices", action="store_true")
    mode.add_argument("--jump", type=int, nargs=2)
    mode.add_argument("--seek", type=int, choices=(-1, 1))
    mode.add_argument("--clear-history", action="store_true")
    mode.add_argument("--pause", action="store_true")
    mode.add_argument("--resume", action="store_true")
    parser.add_argument("--reason", default="stop command")
    parser.add_argument("--source", default="hook")
    parser.add_argument("--background", nargs="?", const="1", default=None)
    parser.add_argument("--generation", type=int)
    parser.add_argument("--cwd", default="")
    parser.add_argument("--workspace-id", default="")
    parser.add_argument("--entry", default="")
    parser.add_argument("--label", default="")
    parser.add_argument("--start", type=int, default=1)
    parser.add_argument("--queue-id", default="")
    parser.add_argument("--workspace-name", default="")
    parser.add_argument("--agent", default="")
    # Flags from workers queued by older versions (--voice, --rate) are ignored by parse_known_args.
    return parser


def _report(result):
    ok, message = result
    print(message)
    sys.exit(0 if ok else 2)


def main():
    args, _unknown = _parser().parse_known_args()
    try:
        if args.write_state:
            write_state_mode()
        elif args.toggle_state:
            toggle_state_mode()
        elif args.stop:
            print("stopped" if player.stop_previous(args.reason, strict=True) else "idle")
        elif args.speak_entry:
            _report(speak_history_entry(args.speak_entry, args.start))
        elif args.skip:
            _report((True, "Skipped.") if player.skip("Skip") else (False, "Nothing is playing."))
        elif args.play_queued:
            _report(play_queued(args.play_queued))
        elif args.hold_queue:
            playqueue.hold()
        elif args.clear_queue:
            count = playqueue.clear()
            _report((True, f"Cleared {count} waiting repl{'y' if count == 1 else 'ies'}." if count else "The queue is empty."))
        elif args.quiet:
            _report((True, player.set_quiet(args.quiet)))
        elif args.sync_workspaces:
            sync_workspaces_mode()
        elif args.workspace_voice:
            workspace_voice_mode()
        elif args.prepare_voice:
            engines.prepare(args.prepare_voice)
        elif args.stop_neutts_daemon:
            engines.local_voices.stop_neutts_daemon()
        elif args.warm_neutts:
            voice = str(store.load_state().get("voice") or "")
            if voice.startswith("neutts:"):
                engines.local_voices.warm_neutts(voice)
        elif args.transcript:
            print(json.dumps(entry_transcript(args.transcript), ensure_ascii=False))
        elif args.speak_history:
            _report(speak_last_history(args.speak_history))
        elif args.speak_selection:
            _report(speak_selection(args.toggle))
        elif args.speak_text:
            _report(speak_text(sys.stdin.buffer.read().decode("utf-8", "replace"), args.label))
        elif args.clear_history:
            with store.state_lock():
                state = store.load_state()
                state["history_epoch"] = state.get("history_epoch", 0) + 1
                store.save_state(state)
                store._playback_log().unlink(missing_ok=True)
                for pattern in ("*.mp3", "*.json"):
                    for path in (store.HERE / ".voice-cache").glob(pattern):
                        path.unlink(missing_ok=True)
                store.HISTORY.unlink(missing_ok=True)
                store.HISTORY.with_suffix(".tmp").unlink(missing_ok=True)
            _report((True, "History cleared."))
        elif args.voices:
            print(json.dumps(engines.local_voices.catalogue()))
        elif args.jump:
            _report((True, "Moved.") if player.jump(*args.jump) else (False, "Playback changed or sentence unavailable."))
        elif args.seek:
            _report((True, "Moved.") if player.seek(args.seek) else (False, "Nothing is playing."))
        elif args.pause:
            _report((True, "Paused.") if player.pause() else (False, "Nothing is playing."))
        elif args.resume:
            _report((True, "Resumed.") if player.resume() else (False, "Nothing is paused."))
        elif args.prepare:
            engines.prepare(store.load_state().get("voice") or store.DEFAULT_VOICE)
        elif args.worker:
            player.worker_mode(
                args.worker,
                source=args.source,
                background=args.background is not None,
                generation=args.generation,
                cwd=args.cwd,
                workspaceId=args.workspace_id,
                entry=args.entry,
                label=args.label,
                start=args.start,
                queue_id=args.queue_id,
                workspace=args.workspace_name,
                agent=args.agent,
            )
        else:
            hook_mode()
    except SystemExit:
        raise
    except Exception as exc:
        store.log_error(f"speak_response {' '.join(sys.argv[1:2]) or 'hook'} failed", exc)
        # State writes must report failure to the Orca worker; hooks must never fail.
        sys.exit(1 if args.capture or args.stop or args.jump or args.clear_history or args.seek or args.quiet
                 or args.sync_workspaces or args.workspace_voice or args.write_state or args.toggle_state else 0)
    sys.exit(0)


if __name__ == "__main__":
    main()
