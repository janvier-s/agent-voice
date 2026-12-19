"""Replies waiting to be read, first in first out (`.voice-queue.json`).

An automatic reply never interrupts what is playing: it joins this queue and its worker waits
until it is at the head and nothing else plays. A manual read goes to the front and skips the
current read. Stop empties the queue. Every change happens under the state lock.

Automatic replies that wait while the AgentVoice panel is hidden are "parked": they play when it
shows again, except those older than HOLD_AFTER, which become "held". A held reply stays in the
list, never blocks the others, and plays only when asked for (`play`). Replies that arrive or
wait while quiet mode is on are held at once, and stay held when it ends.

Each entry: id, pid (of the waiting or playing worker, once started), session, workspace,
agent, preview (empty when Save history is off), time, front (a manual read, or one asked for), playing,
parked, held, asked.
"""
import json
import os
import time

import store

CAP = 8  # waiting replies kept; the oldest is dropped (it stays in History)
PAUSE_GRACE = 20  # seconds a paused read may hold back waiting replies before it is shelved
HOLD_AFTER = 30 * 60  # seconds a reply may wait for a hidden panel and still play on its own
UNSTARTED = 60  # seconds an entry may wait for its worker process to start


def path():
    return store.HERE / ".voice-queue.json"


def _alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    if os.name == "nt":
        return True
    try:
        os.kill(pid, 0)
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def _load():
    try:
        entries = json.loads(path().read_text(encoding="utf-8")).get("entries", [])
    except (OSError, ValueError, AttributeError):
        return []
    now = time.time()
    kept = []
    for entry in entries if isinstance(entries, list) else []:
        if not isinstance(entry, dict) or not entry.get("id"):
            continue
        if entry.get("pid") is not None and not _alive(entry["pid"]):
            continue  # its worker is gone (crashed or killed)
        if entry.get("pid") is None and now - float(entry.get("time") or 0) > UNSTARTED:
            continue
        kept.append(entry)
    return kept


def _save(entries):
    target = path()
    text = json.dumps({"entries": entries}, ensure_ascii=False)
    try:
        if target.read_text(encoding="utf-8") == text:
            return  # waiting workers ask many times a second: write only changes
    except (OSError, ValueError):
        pass
    tmp = target.with_name(f"{target.name}.{os.getpid()}.tmp")
    try:
        tmp.write_text(text, encoding="utf-8")
        os.replace(tmp, target)
    except OSError:
        tmp.unlink(missing_ok=True)


def entries():
    with store.state_lock():
        return _load()


def _front(queue):
    """Where a manual read goes: after what is playing and the manual reads before it."""
    return max((k + 1 for k, e in enumerate(queue) if e.get("playing") or e.get("front")), default=0)


def _trim(queue):
    """Drop the oldest waiting entries past CAP, in place. Returns the ids removed."""
    removed = []
    waiting = [e for e in queue if not e.get("playing")]
    while len(waiting) > CAP:
        oldest = min((e for e in waiting if not e.get("front")), key=lambda e: e["time"], default=waiting[0])
        removed.append(oldest["id"])
        waiting.remove(oldest)
        queue.remove(oldest)
    return removed


def _ready(queue, hidden):
    """Entries that may play on their own, in order."""
    return [e for e in queue if not e.get("playing") and not e.get("held") and (e.get("front") or not hidden)]


def add(entry_id, session="", workspace="", agent="", preview="", front=False):
    """Queue a read. A waiting entry from the same session is replaced (its turn was superseded);
    past CAP waiting entries the oldest goes. Returns the ids removed."""
    with store.state_lock():
        queue = _load()
        removed = [e["id"] for e in queue if session and not e.get("playing") and e.get("session") == session]
        queue = [e for e in queue if e["id"] not in removed]
        entry = {"id": entry_id, "pid": None, "session": session, "workspace": workspace, "agent": agent,
                 "preview": preview, "time": time.time(), "front": bool(front), "playing": False}
        if front:
            queue.insert(_front(queue), entry)
        else:
            if store.is_quiet(store.load_state()):
                entry["held"] = True
            queue.append(entry)
        removed += _trim(queue)
        _save(queue)
    if removed:
        store.log_event(f"queue: dropped {len(removed)} waiting repl{'y' if len(removed) == 1 else 'ies'}")
    return removed


def claim(entry_id, pid, hidden=False):
    """"go" when this entry may play now (it is then marked playing), "asked" when it may because
    the user picked it, "wait", "parked" when only the panel or the user can start it, or "gone"
    when it was removed (skipped, superseded, dropped or the queue was cleared). `hidden` is True
    while automatic reading is paused by the hidden panel."""
    with store.state_lock():
        queue = _load()
        mine = next((e for e in queue if e["id"] == entry_id), None)
        if mine is None:
            return "gone"
        mine["pid"] = pid
        now = time.time()
        quiet = store.is_quiet(store.load_state())  # read under the lock: nothing slips past its start
        for e in queue:
            if e.get("playing") or e.get("front"):
                continue
            if quiet:
                e["held"] = True
            if hidden:
                e["parked"] = True
            elif e.pop("parked", False) and now - e["time"] > HOLD_AFTER:
                e["held"] = True  # the panel is back, but this one waited too long to start by itself
        busy = any(e.get("playing") for e in queue if e is not mine)
        ready = _ready(queue, hidden)
        if mine.get("playing") or (not busy and ready and ready[0] is mine):
            verdict = "asked" if mine.get("asked") else "go"
            mine["playing"] = True
        else:
            verdict = "wait" if mine in ready else "parked"
        _save(queue)
        return verdict


def park(entry_id):
    """Put a read the hidden panel interrupted back at the head of the queue, unless its session
    has a newer reply waiting."""
    with store.state_lock():
        queue = _load()
        mine = next((e for e in queue if e["id"] == entry_id), None)
        if mine is None:
            return
        queue.remove(mine)
        session = mine.get("session")
        if not session or not any(e.get("session") == session for e in queue):
            mine.update(playing=False, parked=True)
            queue.insert(_front(queue), mine)
            _trim(queue)
        _save(queue)


def play(entry_id):
    """Let the user start a waiting (or held) entry next, ahead of everything else. False when it
    is no longer waiting."""
    with store.state_lock():
        queue = _load()
        mine = next((e for e in queue if e["id"] == entry_id and not e.get("playing")), None)
        if mine is None:
            return False
        for key in ("held", "parked"):
            mine.pop(key, None)
        mine.update(front=True, asked=True)
        queue.remove(mine)
        queue.insert(0, mine)
        _save(queue)
        return True


def hold():
    """Hold every waiting automatic reply: the plugin stopped, so nothing may start by itself."""
    with store.state_lock():
        queue = _load()
        for e in queue:
            if not e.get("playing") and not e.get("front"):
                e.pop("parked", None)
                e["held"] = True
        _save(queue)


def hush():
    """Quiet mode starts: hold everything that waits, and drop manual reads that have not started."""
    with store.state_lock():
        kept = []
        for e in _load():
            if not e.get("playing"):
                if e.get("front") and not e.get("asked"):
                    continue
                e.pop("asked", None)
                e.update(front=False, held=True)
            kept.append(e)
        _save(kept)


def finish(entry_id):
    with store.state_lock():
        queue = _load()
        _save([e for e in queue if e["id"] != entry_id])


def waiting():
    """Entries waiting for their turn."""
    return [e for e in entries() if not e.get("playing")]


def ready(hidden=False):
    """Waiting entries that would play on their own once nothing else does."""
    return _ready(entries(), hidden)


def playing():
    return next((e for e in entries() if e.get("playing")), None)


def clear(everything=False):
    """Empty the waiting list (voice.clearQueue), or the whole queue (Stop). Returns how many went."""
    with store.state_lock():
        queue = _load()
        kept = [] if everything else [e for e in queue if e.get("playing")]
        _save(kept)
        return len(queue) - len(kept)
