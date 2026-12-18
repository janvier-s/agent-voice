#!/usr/bin/env python3
"""Speak the last assistant response aloud via streaming edge-tts -> ffplay.

Supports Stop hooks from Claude Code, Antigravity (AGY in Orca), and Codex,
plus direct reply payloads from the bundled OpenCode 1/2 plugin.

Modes:
  (no args)        Stop-hook mode. Reads hook JSON from stdin, extracts and
                   cleans the last assistant reply, and spawns a detached worker
                   to synthesize + play it. Never blocks, never raises (always
                   exits 0). Emits {"decision":""} on stdout for Antigravity hooks.
  --worker FILE    Worker mode. Reads prose from FILE, waits for the playback queue,
                   streams edge-tts -> ffplay, then cleans up. Runs detached from the hook.
  --write-state    Apply a JSON settings patch from stdin under the shared state lock.
  --toggle-state   Toggle a boolean setting from stdin and print the updated state.
  --stop           Cancels current playback and all older queued workers.

State lives in .voice-state next to this file (shared with voice.py and the
AgentVoice plugin).
"""
import glob
import hashlib
import json
import os
import pathlib
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager

HERE = pathlib.Path(__file__).resolve().parent
STATE = HERE / ".voice-state"
STATE_LOCK = HERE / ".voice-state.lock"
PLAY_LOCK = HERE / ".voice-play.lock"
STOP_GENERATION = HERE / ".voice-stop-generation"
FOCUSED_WORKSPACE = HERE / ".voice-focused-workspace"
PIDFILE = HERE / ".voice-play.pid"

DEFAULT_VOICE = "en-US-AndrewMultilingualNeural"
DEFAULT_RATE = "+15%"

# Microsoft stopped serving audio on legacy non-multilingual short names (close 1006);
# transparently upgrade them to their identical MultilingualNeural equivalents.
VOICE_ALIASES = {
    "en-US-AndrewNeural": "en-US-AndrewMultilingualNeural",
    "en-US-AvaNeural": "en-US-AvaMultilingualNeural",
    "en-US-BrianNeural": "en-US-BrianMultilingualNeural",
    "en-US-EmmaNeural": "en-US-EmmaMultilingualNeural",
}

DEFAULT_STATE = {
    "enabled": True,
    "voice": DEFAULT_VOICE,
    "rate": DEFAULT_RATE,
    "volume": 100,
    "mute_background": True,
    "opencode_integration": True,
    "focused_workspace_only": True,
    "last_hash": "",
}


def find_ffplay():
    """Locate ffplay.exe dynamically so WinGet FFmpeg upgrades never break TTS."""
    found = shutil.which("ffplay")
    if found:
        return found
    local_app = os.environ.get("LOCALAPPDATA", "")
    if local_app:
        link = pathlib.Path(local_app) / "Microsoft" / "WinGet" / "Links" / "ffplay.exe"
        if link.is_file():
            return str(link)
        pattern = str(
            pathlib.Path(local_app)
            / "Microsoft"
            / "WinGet"
            / "Packages"
            / "Gyan.FFmpeg*"
            / "*"
            / "bin"
            / "ffplay.exe"
        )
        matches = sorted(glob.glob(pattern), reverse=True)
        if matches:
            return matches[0]
    return ""


def load_state():
    merged = dict(DEFAULT_STATE)
    try:
        raw = json.loads(STATE.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            merged.update(raw)
    except Exception:
        pass
    return merged


def save_state(d):
    try:
        tmp = STATE.with_suffix(".tmp")
        tmp.write_text(json.dumps(d, indent=2), encoding="utf-8")
        os.replace(tmp, STATE)
    except Exception:
        try:
            STATE.write_text(json.dumps(d, indent=2), encoding="utf-8")
        except Exception:
            pass


_FENCE = re.compile(r"```.*?```", re.DOTALL)
_TILDE = re.compile(r"~~~.*?~~~", re.DOTALL)


def to_prose(md):
    """Strip markdown down to speakable prose: drop code, paths, URLs, markup."""
    t = _FENCE.sub(" ", md)
    t = _TILDE.sub(" ", t)
    t = re.sub(r"`([^`]*)`", r"\1", t)
    t = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", t)
    t = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", t)
    t = re.sub(r"https?://\S+", " ", t)
    t = re.sub(r"file:///\S+", " ", t)
    t = re.sub(r"[A-Za-z]:\\[^\s]+", " ", t)
    t = re.sub(r"(?m)^[\s|:\-]+$", "", t)
    t = t.replace("|", ", ")
    t = re.sub(r"(?m)^\s{0,3}#{1,6}\s*", "", t)
    t = re.sub(r"(?m)^\s*>\s?", "", t)
    t = re.sub(r"(?m)^\s*[-*+]\s+", "", t)
    t = re.sub(r"(?m)^\s*\d+\.\s+", "", t)
    t = re.sub(r"[*_~#>]{1,3}", "", t)
    t = re.sub(r"[ \t]+", " ", t)
    t = re.sub(r"\n{2,}", "\n", t)
    return t.strip()


def last_claude_text(transcript_path):
    """Extract the most recent assistant text blocks from a Claude Code JSONL."""
    try:
        with open(transcript_path, "r", encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except Exception:
        return ""
    for line in reversed(lines):
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue
        if obj.get("type") != "assistant":
            continue
        content = obj.get("message", {}).get("content", [])
        if isinstance(content, str) and content.strip():
            return content.strip()
        if isinstance(content, list):
            parts = [
                b.get("text", "")
                for b in content
                if isinstance(b, dict) and b.get("type") == "text"
            ]
            joined = "\n".join(p for p in parts if p).strip()
            if joined:
                return joined
    return ""


def last_agy_text(transcript_path):
    """Extract the most recent final reply from an Antigravity transcript.jsonl."""
    try:
        with open(transcript_path, "r", encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except Exception:
        return ""
    for line in reversed(lines):
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue
        if obj.get("type") == "PLANNER_RESPONSE":
            content = obj.get("content")
            if isinstance(content, str) and content.strip():
                return content.strip()
    return ""


def last_codex_text(transcript_path):
    """Extract the most recent assistant message from a Codex session JSONL."""
    try:
        with open(transcript_path, "r", encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except Exception:
        return ""
    for line in reversed(lines):
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue
        if obj.get("type") == "response_item":
            payload = obj.get("payload") or {}
            if payload.get("type") == "message" and payload.get("role") == "assistant":
                parts = []
                for c in payload.get("content") or []:
                    if isinstance(c, dict) and c.get("type") in ("output_text", "text"):
                        txt = c.get("text", "")
                        if txt:
                            parts.append(txt)
                joined = "\n".join(parts).strip()
                if joined:
                    return joined
    return ""


def last_user_text(transcript_path):
    """Extract the latest human/user prompt from Claude or Codex JSONL."""
    try:
        with open(transcript_path, "r", encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except Exception:
        return ""
    for line in reversed(lines):
        try:
            obj = json.loads(line)
        except Exception:
            continue
        content = None
        if obj.get("type") == "user":
            content = obj.get("message", {}).get("content", [])
        elif obj.get("type") == "response_item":
            payload = obj.get("payload") or {}
            if payload.get("type") == "message" and payload.get("role") == "user":
                content = payload.get("content") or []
        if isinstance(content, str) and content.strip():
            return content.strip()
        if isinstance(content, list):
            parts = [
                item.get("text", "")
                for item in content
                if isinstance(item, dict) and item.get("type") in ("text", "input_text", "output_text")
            ]
            joined = "\n".join(part for part in parts if part).strip()
            if joined:
                return joined
    return ""


def transcript_user_text(transcript_path):
    """Collect user-authored text without matching markers in assistant replies."""
    parts = []
    try:
        with open(transcript_path, "r", encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except Exception:
        return ""
    for line in lines:
        try:
            obj = json.loads(line)
        except Exception:
            continue
        content = None
        if obj.get("type") == "user":
            content = obj.get("message", {}).get("content", [])
        elif obj.get("type") == "response_item":
            payload = obj.get("payload") or {}
            if payload.get("type") == "message" and payload.get("role") == "user":
                content = payload.get("content") or []
        if isinstance(content, str):
            parts.append(content)
        elif isinstance(content, list):
            parts.extend(
                item.get("text", "")
                for item in content
                if isinstance(item, dict) and item.get("type") in ("text", "input_text", "output_text")
            )
    return "\n".join(parts).lower()


def transcript_has_background_marker(transcript_path):
    """Find explicit dispatch/automation provenance in user transcript text."""
    text = transcript_user_text(transcript_path)
    return any(marker in text for marker in (
        "you are a dispatched worker",
        "your task id is: task_",
        "[orca sent this automation run.",
        "[orca sent this background update.",
        "[automation",
        "[orca: a scheduled",
        "[orca: cron",
        "[orca: worker",
    ))


def is_background_run(data):
    """Return True when this Stop event belongs to a background worker/automation."""
    if data.get("background") is True:
        return True
    hook_name = str(data.get("hook_event_name") or data.get("hookEventName") or "").lower()
    if hook_name == "subagentstop" or data.get("agent_transcript_path"):
        return True
    metadata = data.get("metadata") or {}
    if metadata.get("source") == "automation" or metadata.get("automation"):
        return True
    if data.get("automation"):
        return True
    for var in (
        "ORCA_AUTOMATION_ID",
        "ORCA_DISPATCH_ID",
        "ORCA_TASK_ID",
        "CLAUDE_CODE_SUBAGENT",
    ):
        if os.environ.get(var):
            return True
    cwd = str(data.get("cwd") or "").lower()
    if "claude-mem-observer-sessions" in cwd or ("claude-mem" in cwd and "observer-sessions" in cwd):
        return True
    last_in = str(data.get("lastUserInput") or data.get("last_user_input") or "").lstrip()
    for prefix in (
        "[Automation",
        "[Orca: a scheduled",
        "[Orca: cron",
        "[Message]",
        "[Orca: worker",
    ):
        if last_in.startswith(prefix):
            return True
    lowered = last_in.lower()
    for marker in (
        "[orca sent this automation run.",
        "[orca sent this background update.",
        "you are a dispatched worker",
        "your task id is: task_",
    ):
        if marker in lowered:
            return True
    for key in ("transcript_path", "agent_transcript_path"):
        path = data.get(key)
        if path and transcript_has_background_marker(path):
            return True
    return False


def read_focused_workspace():
    try:
        value = json.loads(FOCUSED_WORKSPACE.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else None
    except Exception:
        return None


def path_within(path, root):
    if not path or not root:
        return False
    try:
        candidate = os.path.normcase(os.path.realpath(path))
        parent = os.path.normcase(os.path.realpath(root))
        return os.path.commonpath([candidate, parent]) == parent
    except (ValueError, OSError):
        return False


def is_focused_workspace(data):
    focused = read_focused_workspace()
    if not focused:
        return False
    workspace_id = (
        data.get("workspaceId")
        or data.get("worktreeId")
        or os.environ.get("ORCA_WORKTREE_ID")
        or ""
    )
    if workspace_id and focused.get("workspaceId"):
        return workspace_id == focused.get("workspaceId")
    cwd = data.get("cwd") or os.environ.get("PWD") or ""
    return path_within(cwd, focused.get("path") or "")


def spawn_worker(prose, voice=None, rate=None, source="hook", background=False, generation=None, cwd="", workspaceId=""):
    tf = tempfile.NamedTemporaryFile(
        "w", suffix=".txt", delete=False, encoding="utf-8"
    )
    tf.write(prose)
    tf.close()

    exe = sys.executable
    pyw = pathlib.Path(exe).with_name("pythonw.exe")
    if pyw.exists():
        exe = str(pyw)

    cmd = [exe, str(pathlib.Path(__file__).resolve()), "--worker", tf.name, "--source", source]
    if background:
        cmd.extend(["--background", "1"])
    if generation is not None:
        cmd.extend(["--generation", str(generation)])
    if cwd:
        cmd.extend(["--cwd", cwd])
    if workspaceId:
        cmd.extend(["--workspace-id", workspaceId])
    if voice:
        cmd.extend(["--voice", voice])
    if rate:
        cmd.extend(["--rate", rate])

    if os.name == "nt":
        DETACHED = 0x00000008
        NEW_GROUP = 0x00000200
        NO_WINDOW = 0x08000000
        try:
            subprocess.Popen(
                cmd,
                creationflags=DETACHED | NEW_GROUP | NO_WINDOW,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                close_fds=True,
            )
        except Exception:
            pass
    else:
        try:
            subprocess.Popen(
                cmd,
                start_new_session=True,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                close_fds=True,
            )
        except Exception:
            pass


def response_hash(prose, message_id=""):
    """Deduplicate repeated hook deliveries without suppressing later identical replies."""
    identity = str(message_id or "")
    return hashlib.sha1((identity + "\0" + prose).encode("utf-8")).hexdigest()


@contextmanager
def file_lock(path, attempts=100):
    """Serialize file access; attempts=None waits indefinitely on Windows."""
    with open(path, "a+b") as lock:
        if os.name == "nt":
            import msvcrt

            lock.seek(0, os.SEEK_END)
            if lock.tell() == 0:
                lock.write(b"\0")
                lock.flush()
            lock.seek(0)
            attempt = 0
            while attempts is None or attempt < attempts:
                try:
                    msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError:
                    attempt += 1
                    if attempts is not None and attempt >= attempts:
                        raise
                    time.sleep(0.05)
            try:
                yield
            finally:
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(lock.fileno(), fcntl.LOCK_UN)


@contextmanager
def state_lock():
    with file_lock(STATE_LOCK):
        yield


@contextmanager
def playback_lock():
    # Clips can be much longer than the short state-lock retry window.
    with file_lock(PLAY_LOCK, attempts=None):
        yield


def mutate_state(mutator):
    """Apply a state change while holding the shared worker/hook lock."""
    with state_lock():
        state = load_state()
        mutator(state)
        save_state(state)
        return state


def update_state(updates):
    return mutate_state(lambda state: state.update(updates))


def toggle_state(key):
    return mutate_state(lambda state: state.__setitem__(key, not state.get(key, True)))


def write_state_mode():
    """Apply an Orca worker settings patch without overwriting a newer reply hash."""
    data = json.loads(sys.stdin.read())
    if not isinstance(data, dict):
        raise ValueError("State payload must be a JSON object")
    data.pop("last_hash", None)
    update_state(data)


def toggle_state_mode():
    """Toggle a boolean under the same lock used by CLI and reply hooks."""
    data = json.loads(sys.stdin.read())
    key = data.get("key") if isinstance(data, dict) else None
    if key not in ("enabled", "opencode_integration", "mute_background"):
        raise ValueError("Unsupported boolean state key")
    state = toggle_state(key)
    sys.stdout.write(json.dumps(state))


def claim_response(data, prose):
    """Atomically claim a reply for playback, or return None when it must be skipped."""
    with state_lock():
        state = load_state()
        if not state.get("enabled", True):
            return None
        if data.get("source") == "opencode" and not state.get("opencode_integration", True):
            return None
        if state.get("mute_background", True) and is_background_run(data):
            return None
        if state.get("focused_workspace_only", True) and not is_focused_workspace(data):
            return None
        h = response_hash(prose, data.get("messageID") or data.get("message_id"))
        if h == state.get("last_hash"):
            return None
        state["last_hash"] = h
        save_state(state)
        # Internal only: capture the ticket while Stop and acceptance are serialized.
        state["_playback_generation"] = read_stop_generation()
        return state


def hook_mode():
    raw_in = ""
    try:
        raw_in = sys.stdin.read()
        data = json.loads(raw_in) if raw_in.strip() else {}
    except Exception:
        data = {}

    # Detect Antigravity (AGY) Stop hook by camelCase keys
    is_agy = (
        "transcriptPath" in data
        or "hookEventName" in data
        or "terminationReason" in data
        or "conversationId" in data
    )

    try:
        raw_text = ""
        if is_agy:
            reason = str(data.get("terminationReason") or "")
            if reason and reason not in ("NO_TOOL_CALL", "TERMINAL_STEP_TYPE"):
                return
            tp = data.get("transcriptPath")
            if tp and os.path.exists(tp):
                raw_text = last_agy_text(tp)
        elif isinstance(data.get("last_assistant_message"), str) and data["last_assistant_message"].strip():
            raw_text = data["last_assistant_message"].strip()
        else:
            tp = data.get("transcript_path") or data.get("agent_transcript_path")
            if tp and os.path.exists(tp):
                raw_text = last_claude_text(tp) or last_codex_text(tp)
                if not data.get("lastUserInput"):
                    data["lastUserInput"] = last_user_text(tp)

        stripped = raw_text.strip()
        if not stripped or stripped == "NO_REPLY" or stripped.startswith("NO_REPLY\n"):
            return

        prose = to_prose(stripped)
        if len(prose) < 2:
            return

        background = is_background_run(data)
        state = claim_response(data, prose)
        if state is None:
            return
        generation = state.pop("_playback_generation", read_stop_generation())
        spawn_worker(
            prose,
            voice=state.get("voice") or DEFAULT_VOICE,
            rate=state.get("rate") or DEFAULT_RATE,
            source=str(data.get("source") or "hook"),
            background=background,
            generation=generation,
            cwd=str(data.get("cwd") or ""),
            workspaceId=str(
                data.get("workspaceId")
                or data.get("worktreeId")
                or os.environ.get("ORCA_WORKTREE_ID")
                or ""
            ),
        )
    finally:
        if is_agy:
            try:
                sys.stdout.write('{"decision":""}\n')
                sys.stdout.flush()
            except Exception:
                pass


def read_stop_generation():
    try:
        return int(STOP_GENERATION.read_text(encoding="utf-8").strip())
    except Exception:
        return 0


def stop_previous():
    """Cancel the current clip and every queued worker from older generations."""
    killed = False
    with state_lock():
        generation = read_stop_generation() + 1
        try:
            tmp = STOP_GENERATION.with_suffix(".tmp")
            tmp.write_text(str(generation), encoding="utf-8")
            os.replace(tmp, STOP_GENERATION)
        except Exception:
            pass
        try:
            pid = int(PIDFILE.read_text(encoding="utf-8").strip())
        except Exception:
            pid = 0
        if pid > 0:
            try:
                if os.name == "nt":
                    subprocess.run(
                        ["taskkill", "/F", "/PID", str(pid)],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                else:
                    os.kill(pid, signal.SIGKILL)
                killed = True
            except Exception:
                pass
        # A newer worker may publish only after this lock is released. Never
        # erase its PID while cleaning up the process stopped above.
        try:
            if PIDFILE.exists() and PIDFILE.read_text(encoding="utf-8").strip() == str(pid):
                PIDFILE.unlink(missing_ok=True)
        except Exception:
            pass
    return killed


def playback_allowed(source, background, state, data=None):
    if source == "test":
        return True
    if not state.get("enabled", True):
        return False
    if source == "opencode" and not state.get("opencode_integration", True):
        return False
    if state.get("focused_workspace_only", True) and not is_focused_workspace(data or {}):
        return False
    if background and state.get("mute_background", True):
        return False
    return True


def worker_mode(textfile, voice=None, rate=None, source="hook", background=False, generation=None, cwd="", workspaceId=""):
    try:
        prose = pathlib.Path(textfile).read_text(encoding="utf-8")
    except Exception:
        prose = ""
    finally:
        try:
            os.unlink(textfile)
        except Exception:
            pass
    if not prose.strip():
        return

    ffplay = find_ffplay()
    if not ffplay:
        return

    import asyncio
    import queue
    import threading
    import edge_tts

    if generation is None:
        generation = read_stop_generation()
    focus_data = {"cwd": cwd, "workspaceId": workspaceId}
    with playback_lock():
        # State and generation are checked again after waiting so disabled or
        # cancelled replies never start playing from the queue.
        with state_lock():
            if generation != read_stop_generation():
                return
            state = load_state()
            if not playback_allowed(source, background, state, focus_data):
                return
            raw_voice = voice or state.get("voice") or DEFAULT_VOICE
            use_voice = VOICE_ALIASES.get(raw_voice, raw_voice)
            use_rate = rate or state.get("rate") or DEFAULT_RATE
            try:
                use_volume = max(0, min(100, int(round(float(state.get("volume", 100))))))
            except Exception:
                use_volume = 100
            audio_filter = "apad=pad_dur=0.8"
            if use_volume != 100:
                audio_filter = f"volume={use_volume / 100:.2f},{audio_filter}"
            try:
                proc = subprocess.Popen(
                    [
                        ffplay,
                        "-nodisp",
                        "-autoexit",
                        "-loglevel",
                        "quiet",
                        "-af",
                        audio_filter,
                        "-i",
                        "pipe:0",
                    ],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            except Exception:
                return
            try:
                PIDFILE.write_text(str(proc.pid), encoding="utf-8")
            except Exception:
                proc.kill()
                proc.wait()
                return

        q = queue.Queue()
        playback_failed = threading.Event()

        def feed():
            while True:
                data = q.get()
                if data is None:
                    break
                try:
                    proc.stdin.write(data)
                    proc.stdin.flush()
                except Exception:
                    playback_failed.set()
                    break

        writer = threading.Thread(target=feed, daemon=True)
        writer.start()

        async def pump():
            async for chunk in edge_tts.Communicate(prose, use_voice, rate=use_rate).stream():
                if generation != read_stop_generation():
                    try:
                        proc.kill()
                    except Exception:
                        pass
                    return
                if playback_failed.is_set():
                    return
                if not playback_allowed(source, background, load_state(), focus_data):
                    try:
                        proc.kill()
                    except Exception:
                        pass
                    return
                if chunk["type"] == "audio":
                    q.put(chunk["data"])

        try:
            asyncio.run(pump())
            if generation == read_stop_generation():
                try:
                    (HERE / ".voice-last-error.log").unlink(missing_ok=True)
                except Exception:
                    pass
        except Exception as exc:
            if generation == read_stop_generation():
                try:
                    (HERE / ".voice-last-error.log").write_text(
                        f"{type(exc).__name__}: {exc}\n", encoding="utf-8"
                    )
                except Exception:
                    pass
        finally:
            q.put(None)
            try:
                writer.join()
            except Exception:
                pass
            try:
                proc.stdin.close()
            except Exception:
                pass
            try:
                proc.wait()
            except Exception:
                pass
            try:
                if PIDFILE.exists() and PIDFILE.read_text(encoding="utf-8").strip() == str(proc.pid):
                    PIDFILE.unlink(missing_ok=True)
            except Exception:
                pass


def main():
    try:
        args = sys.argv[1:]
        if args == ["--write-state"]:
            try:
                write_state_mode()
            except Exception:
                sys.exit(1)
            sys.exit(0)
        if args == ["--toggle-state"]:
            try:
                toggle_state_mode()
            except Exception:
                sys.exit(1)
            sys.exit(0)
        if "--stop" in args:
            stop_previous()
        elif len(args) >= 2 and args[0] == "--worker":
            voice = None
            rate = None
            source = "hook"
            background = False
            generation = None
            cwd = ""
            workspaceId = ""
            if "--cwd" in args:
                i = args.index("--cwd")
                if i + 1 < len(args):
                    cwd = args[i + 1]
            if "--workspace-id" in args:
                i = args.index("--workspace-id")
                if i + 1 < len(args):
                    workspaceId = args[i + 1]
            if "--generation" in args:
                i = args.index("--generation")
                if i + 1 < len(args):
                    generation = int(args[i + 1])
            if "--background" in args:
                background = True
            if "--source" in args:
                i = args.index("--source")
                if i + 1 < len(args):
                    source = args[i + 1]
            if "--voice" in args:
                i = args.index("--voice")
                if i + 1 < len(args):
                    voice = args[i + 1]
            if "--rate" in args:
                i = args.index("--rate")
                if i + 1 < len(args):
                    rate = args[i + 1]
            worker_mode(args[1], voice=voice, rate=rate, source=source, background=background, generation=generation, cwd=cwd, workspaceId=workspaceId)
        else:
            hook_mode()
    except Exception:
        pass
    sys.exit(0)


if __name__ == "__main__":
    main()
