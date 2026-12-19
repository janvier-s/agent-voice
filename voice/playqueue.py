"""Replies waiting to be read, first in first out (`.voice-queue.json`).

An automatic reply never interrupts what is playing: it joins this queue and its worker waits
until it is at the head and nothing else plays. A manual read goes to the front and skips the
current read. Stop empties the queue. Every change happens under the state lock.

Each entry: id, pid (of the waiting or playing worker, once started), session, workspace,
agent, preview (empty when Save history is off), time, front (a manual read), playing.
"""
import json
import os
import time

import store

CAP = 8  # waiting replies kept; the oldest is dropped (it stays in History)
PAUSE_GRACE = 20  # seconds a paused read may hold back waiting replies before it is shelved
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
    tmp = target.with_name(f"{target.name}.{os.getpid()}.tmp")
    try:
        tmp.write_text(json.dumps({"entries": entries}, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, target)
    except OSError:
        tmp.unlink(missing_ok=True)


def entries():
    with store.state_lock():
        return _load()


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
            at = sum(1 for e in queue if e.get("playing") or e.get("front"))
            queue.insert(at, entry)
        else:
            queue.append(entry)
        waiting = [e for e in queue if not e.get("playing")]
        while len(waiting) > CAP:
            oldest = min((e for e in waiting if not e.get("front")), key=lambda e: e["time"], default=waiting[0])
            removed.append(oldest["id"])
            waiting.remove(oldest)
            queue.remove(oldest)
        _save(queue)
    if removed:
        store.log_event(f"queue: dropped {len(removed)} waiting repl{'y' if len(removed) == 1 else 'ies'}")
    return removed


def claim(entry_id, pid):
    """"go" when this entry may play now (it is then marked playing), "wait", or "gone" when it
    was removed (skipped, superseded, dropped or the queue was cleared)."""
    with store.state_lock():
        queue = _load()
        mine = next((e for e in queue if e["id"] == entry_id), None)
        if mine is None:
            return "gone"
        mine["pid"] = pid
        busy = any(e.get("playing") for e in queue if e is not mine)
        head = next((e for e in queue if not e.get("playing")), None)
        verdict = "go" if mine.get("playing") or (not busy and head is mine) else "wait"
        if verdict == "go":
            mine["playing"] = True
        _save(queue)
        return verdict


def finish(entry_id):
    with store.state_lock():
        queue = _load()
        _save([e for e in queue if e["id"] != entry_id])


def waiting():
    """Entries waiting for their turn."""
    return [e for e in entries() if not e.get("playing")]


def playing():
    return next((e for e in entries() if e.get("playing")), None)


def clear(everything=False):
    """Empty the waiting list (voice.clearQueue), or the whole queue (Stop). Returns how many went."""
    with store.state_lock():
        queue = _load()
        kept = [] if everything else [e for e in queue if e.get("playing")]
        _save(kept)
        return len(queue) - len(kept)
