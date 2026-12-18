"""Shared AgentVoice state: .voice-state, locks, reply history and the focused workspace.

Every file lives next to these scripts (or in the custom voice folder they were copied to),
so the Orca worker, the hooks, the OpenCode plugin and voice.py all see the same state.
"""
import json
import os
import pathlib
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
MAX_ERROR_LOG_BYTES = 20_000
MAX_HISTORY_ENTRIES = 60
DEFAULT_VOICE = "en-US-AndrewMultilingualNeural"
DEFAULT_RATE = "-5%"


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
    "enabled": True,
    "voice": DEFAULT_VOICE,
    "rate": DEFAULT_RATE,
    "volume": 100,
    "mute_background": True,
    "opencode_integration": True,
    "focused_workspace_only": True,
    "last_hash": "",
}


def load_state():
    merged = dict(DEFAULT_STATE)
    try:
        raw = json.loads(STATE.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            merged.update(raw)
    except Exception:
        pass
    if merged.get("rate") not in ALLOWED_RATES:
        merged["rate"] = DEFAULT_RATE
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
    return mutate_state(lambda state: state.update(updates))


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


def record_history(user_text="", assistant_text="", source="", session_id=""):
    """Remember recent prompts and replies so the user can replay any of them."""
    user_text = str(user_text or "").strip()
    assistant_text = str(assistant_text or "").strip()
    if not user_text and not assistant_text:
        return
    with state_lock():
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
            return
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
                "timestamp": now,
            })

        add("user", user_text)
        add("assistant", assistant_text)
        save_history(entries[-MAX_HISTORY_ENTRIES:])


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


def log_error(context, exc=None):
    """Append a failure to .voice-last-error.log; hooks stay silent, so this is the trail."""
    detail = ""
    if exc is not None:
        detail = "".join(traceback.format_exception_only(type(exc), exc)).strip()
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} {context}{': ' + detail if detail else ''}\n"
    try:
        old = _error_log().read_text(encoding="utf-8") if _error_log().exists() else ""
        _error_log().write_text((old + line)[-MAX_ERROR_LOG_BYTES:], encoding="utf-8")
    except OSError:
        pass


def clear_error():
    try:
        _error_log().unlink(missing_ok=True)
    except OSError:
        pass
