"""Shared AgentVoice state: .voice-state, locks, reply history and the focused workspace.

Every file lives next to these scripts (or in the custom voice folder they were copied to),
so the Orca worker, the hooks, the OpenCode plugin and voice.py all see the same state.
"""
import json
import os
import pathlib
import re
import time
import traceback
import uuid
from contextlib import contextmanager

HERE = pathlib.Path(__file__).resolve().parent
STATE = HERE / ".voice-state"
STATE_LOCK = HERE / ".voice-state.lock"
PLAY_LOCK = HERE / ".voice-play.lock"
STOP_GENERATION = HERE / ".voice-stop-generation"
FOCUSED_WORKSPACE = HERE / ".voice-focused-workspace"
HISTORY = HERE / ".voice-history.json"
PIDFILE = HERE / ".voice-play.pid"
PAUSE = HERE / ".voice-pause"  # pid of the playback worker that is paused
MAX_ERROR_LOG_BYTES = 20_000
MAX_PLAYBACK_LOG_BYTES = 40_000
MAX_HISTORY_ENTRIES = 60
DEFAULT_VOICE = "piper:en_US-hfc_male-medium"
DEFAULT_RATE = "-5%"
AUTOMATIC = ("hook", "orca", "opencode")  # sources of replies nobody asked to hear one by one


# Microsoft stopped serving audio on legacy non-multilingual short names (close 1006);
# transparently upgrade them to their identical MultilingualNeural equivalents.
VOICE_ALIASES = {
    "en-US-AndrewNeural": "en-US-AndrewMultilingualNeural",
    "en-US-AvaNeural": "en-US-AvaMultilingualNeural",
    "en-US-BrianNeural": "en-US-BrianMultilingualNeural",
    "en-US-EmmaNeural": "en-US-EmmaMultilingualNeural",
}


ALLOWED_RATES = (
    "-25%",
    "-15%",
    "-5%",
    "+0%",
    "+5%",
    "+15%",
    "+25%",
    "+32%",
    "+50%",
    "+64%",
    "+75%",
    "+100%",
    "+153%",
)


DEFAULT_STATE = {
    "record_history": True,
    "enabled": True,
    "voice": DEFAULT_VOICE,
    "rate": DEFAULT_RATE,
    "volume": 100,
    "mute_background": True,
    "opencode_integration": False,
    "focused_workspace_only": True,
    "read_links_and_ids": False,
    "announce_workspace": True,
    "read_when_hidden": False,
    "read_tables": False,
    "read_technical_output": False,
    "workspace_voices": False,
    "keep_neutts_warm": False,
    "disabled_voices": [],
    "piper_voices": [],
    "panel_hidden": False,
    "quiet_until": 0,
    "last_hash": "",
}


def _migrated(raw):
    """Saved state with the setting name used before 1.26.0 (the reverse switch) carried over."""
    state = dict(raw)
    skip = state.pop("skip_technical_output", None)
    if isinstance(skip, bool):
        state.setdefault("read_technical_output", not skip)
    return state


def load_state():
    merged = dict(DEFAULT_STATE)
    try:
        raw = json.loads(STATE.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            merged.update(_migrated(raw))
    except Exception:
        pass
    if merged.get("rate") not in ALLOWED_RATES:
        merged["rate"] = DEFAULT_RATE
    return merged


QUIET_ALWAYS = -1  # quiet_until: no end time, quiet until the user turns it off


def is_quiet(state, now=None):
    """Quiet mode (a call) is on: automatic replies wait in Up next until the user plays them.
    `quiet_until` is epoch milliseconds, so it ends by itself even if nothing runs then."""
    until = state.get("quiet_until")
    if isinstance(until, bool) or not isinstance(until, (int, float)):
        return False
    return until == QUIET_ALWAYS or until > (time.time() if now is None else now) * 1000


def status_file(kind):
    """Status file for "playback" (what is being read) or "setup" (Piper install, downloads)."""
    return HERE / (".voice-status.json" if kind == "playback" else ".voice-setup.json")


def write_status(kind, data):
    """Publish progress for the panel (via the Orca worker). Never raises."""
    try:
        payload = dict(data, pid=os.getpid(), updated=time.time())
        if kind == "playback" and ("lines" in data or "preview" in data):
            with state_lock():
                if not load_state().get("record_history", True):
                    payload.pop("wordIndex", None)
                    payload.pop("lines", None)
                    payload.pop("preview", None)
                _publish_status(kind, payload)
        else:
            _publish_status(kind, payload)
    except OSError:
        pass


def _publish_status(kind, payload):
    try:
        path = status_file(kind)
        tmp = path.with_name(path.name + f".{os.getpid()}.tmp")
        tmp.write_text(json.dumps(payload), encoding="utf-8")
        os.replace(tmp, path)
    except Exception:
        pass


def read_status(kind):
    try:
        data = json.loads(status_file(kind).read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def set_paused(pid):
    """Pause the playback worker `pid`, or resume (None)."""
    try:
        if pid is None:
            PAUSE.unlink(missing_ok=True)
        else:
            PAUSE.write_text(str(int(pid)), encoding="utf-8")
    except OSError:
        pass


def skip_path():
    """Holds the pid of the playback worker told to end (skipped, or replaced by a manual read)."""
    return HERE / ".voice-skip"


def set_skipped(pid):
    """Tell playback worker `pid` to end, leaving the queue and other workers alone."""
    try:
        skip_path().write_text(str(int(pid)), encoding="utf-8")
    except OSError:
        pass


def skipped_pid():
    try:
        return int(skip_path().read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return None


def paused_pid():
    try:
        return int(PAUSE.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return None


def clear_status(kind):
    """Mark `kind` idle, unless another process has published newer status since."""
    try:
        current = json.loads(status_file(kind).read_text(encoding="utf-8"))
        if current.get("pid") != os.getpid():
            return
    except Exception:
        pass
    write_status(kind, {"phase": "idle"})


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
    def apply(state):
        state.update(updates)
        if updates.get("record_history") is False:
            # Drop even a paused transcript without transferring ownership to the settings process.
            status = read_status("playback")
            if "lines" in status or "preview" in status:
                status.pop("wordIndex", None)
                status.pop("lines", None)
                status.pop("preview", None)
                _publish_status("playback", status)
    return mutate_state(apply)


def toggle_state(key):
    return mutate_state(lambda state: state.__setitem__(key, not state.get(key, True)))


def load_history():
    try:
        raw = json.loads(HISTORY.read_text(encoding="utf-8"))
        entries = raw.get("entries") if isinstance(raw, dict) else raw
        if not isinstance(entries, list):
            return []
        return [
            entry
            for entry in entries
            if isinstance(entry, dict)
            and entry.get("id")
            and entry.get("role") in ("user", "assistant")
            and isinstance(entry.get("text"), str)
            and entry["text"].strip()
            and not is_machine_text(entry["text"])
        ]
    except Exception:
        return []


def save_history(entries):
    try:
        tmp = HISTORY.with_suffix(".tmp")
        tmp.write_text(json.dumps({"version": 1, "entries": entries}, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, HISTORY)
    except Exception:
        pass


# Harness notices sent as user turns: tags like <background-result ...>, skill instructions,
# and the summary that continues a compacted session. Mirrored in src/state.ts.
_MACHINE_TEXT = re.compile(
    r"^(?:<[a-z][\w-]*(?:[\s>]|/>)|Base directory for this skill:|This session is being continued from a previous conversation|──── From:|\[Agent mail\.)",
    re.IGNORECASE,
)


def is_machine_text(text):
    """Harness notices sent as user turns (<background-result ...>, <task-notification>, ...)."""
    return bool(_MACHINE_TEXT.match(str(text or "").strip()))


def record_history(user_text="", assistant_text="", source="", session_id="", cwd=""):
    """Remember recent prompts and replies so the user can replay any of them."""
    user_text = str(user_text or "").strip()
    assistant_text = str(assistant_text or "").strip()
    if is_machine_text(user_text):
        user_text = ""
    if not user_text and not assistant_text:
        return ""
    with state_lock():
        state = load_state()
        if source == "opencode" and not state.get("opencode_integration", False):
            return ""
        if not state.get("record_history", True):
            return ""
        entries = load_history()
        if (
            user_text
            and assistant_text
            and len(entries) >= 2
            and entries[-2].get("role") == "user"
            and entries[-2].get("text") == user_text
            and entries[-1].get("role") == "assistant"
            and entries[-1].get("text") == assistant_text
        ):
            return str(entries[-1].get("id") or "")
        now = int(time.time() * 1000)

        def add(role, text):
            if not text:
                return
            if entries and entries[-1].get("role") == role and entries[-1].get("text") == text:
                return
            entries.append({
                "id": uuid.uuid4().hex[:12],
                "role": role,
                "text": text,
                "source": str(source or ""),
                "sessionID": str(session_id or ""),
                "cwd": str(cwd or ""),
                "timestamp": now,
            })

        add("user", user_text)
        add("assistant", assistant_text)
        save_history(entries[-MAX_HISTORY_ENTRIES:])
        last = entries[-1] if entries else {}
        return str(last.get("id") or "") if last.get("role") == "assistant" else ""


def read_stop_generation():
    try:
        return int(STOP_GENERATION.read_text(encoding="utf-8").strip())
    except Exception:
        return 0


def state_volume(state):
    try:
        return max(0, min(100, int(round(float(state.get("volume", 100))))))
    except Exception:
        return 100


def _error_log():
    return HERE / ".voice-last-error.log"


def _playback_log():
    return HERE / ".voice-playback.log"


def _append_log(path, message, limit):
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} [{os.getpid()}] {message}\n"
    try:
        old = path.read_text(encoding="utf-8") if path.exists() else ""
        text = old + line
        if len(text) > limit:
            text = text[-limit:]
            text = text[text.find("\n") + 1:]  # never keep a cut-off first line
        path.write_text(text, encoding="utf-8")
    except OSError:
        pass


def log_error(context, exc=None):
    """Append a failure to .voice-last-error.log; hooks stay silent, so this is the trail.

    Entries are kept (bounded) rather than cleared by the next success, so a failure that
    cut a reply short is still there when someone looks.
    """
    detail = ""
    if exc is not None:
        detail = "".join(traceback.format_exception_only(type(exc), exc)).strip()
    _append_log(_error_log(), f"{context}{': ' + detail if detail else ''}", MAX_ERROR_LOG_BYTES)


def log_event(message):
    """Append to .voice-playback.log: what started, restarted, stopped or ended, and why."""
    _append_log(_playback_log(), message, MAX_PLAYBACK_LOG_BYTES)
