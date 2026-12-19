"""A voice per workspace (`.voice-workspaces.json`), so a voice tells which agent is talking.

The Orca worker writes what only it knows: the workspaces Orca lists (`roots`) and the voices
that may be picked automatically (`pool`, best first, for the current engine and language).
Workspaces get their voice here, the first time one is read or listed, and keep it:

    {"roots": [{"id", "path", "name"}], "pool": [voice id],
     "workspaces": {path: {"name", "voice", "auto"}}}

An empty voice means the main voice, which the first workspace keeps. `auto` is False once the
user picked the voice. Callers hold the state lock for every function that takes no lock itself.
"""
import json
import os

import store


def path():
    return store.HERE / ".voice-workspaces.json"


def load():
    try:
        data = json.loads(path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    if not isinstance(data, dict):
        data = {}
    roots = data.get("roots")
    pool = data.get("pool")
    rows = data.get("workspaces")
    return {
        "roots": _roots(roots),
        "pool": [v for v in pool if isinstance(v, str) and v] if isinstance(pool, list) else [],
        "workspaces": {key: {"name": str(row.get("name") or ""), "voice": str(row.get("voice") or ""),
                             "auto": row.get("auto") is not False}
                       for key, row in rows.items() if isinstance(row, dict)} if isinstance(rows, dict) else {},
    }


def _save(data):
    target = path()
    text = json.dumps(data, ensure_ascii=False)
    try:
        if target.read_text(encoding="utf-8") == text:
            return
    except (OSError, ValueError):
        pass
    tmp = target.with_name(f"{target.name}.{os.getpid()}.tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, target)


def _roots(value):
    return [{"id": str(r.get("id") or ""), "path": r["path"], "name": str(r.get("name") or "")}
            for r in (value if isinstance(value, list) else [])
            if isinstance(r, dict) and isinstance(r.get("path"), str) and r["path"]]


def _root_for(data, cwd, workspace_id=""):
    """The Orca workspace a reply came from: by id, else the deepest one holding `cwd`."""
    if workspace_id:
        found = next((r for r in data["roots"] if r["id"] == workspace_id), None)
        if found:
            return found
    inside = [r for r in data["roots"] if store.path_within(cwd, r["path"])] if cwd else []
    return max(inside, key=lambda r: len(os.path.realpath(r["path"])), default=None)


def _choose(data):
    """The main voice for the first workspace, then the pool voice fewest workspaces use."""
    used = [row["voice"] for row in data["workspaces"].values()]
    if "" not in used or not data["pool"]:
        return ""
    return min(data["pool"], key=used.count)


def _learn(data, root):
    if root["path"] not in data["workspaces"]:
        data["workspaces"][root["path"]] = {"name": root["name"], "voice": _choose(data), "auto": True}
    return data["workspaces"][root["path"]]


def voice_for(state, cwd="", workspace_id=""):
    """The voice of the workspace a reply came from, or "" for the main voice (the setting is
    off, or the reply is from no workspace Orca knows)."""
    if not state.get("workspace_voices", False) or not (cwd or workspace_id):
        return ""
    data = load()
    root = _root_for(data, cwd, workspace_id)
    if root is None:
        return ""
    row = _learn(data, root)
    try:
        _save(data)
    except OSError as exc:
        store.log_error("Could not save the workspace voice", exc)
    voice = row["voice"]
    disabled = state.get("disabled_voices", [])
    return "" if isinstance(disabled, list) and voice in disabled else voice


def sync(roots=None, pool=None, seen=()):
    """Take over what the worker knows (None: unknown right now, keep the old). Automatic voices
    that left the pool are picked again; every other workspace keeps its voice. Takes the lock."""
    with store.state_lock():
        data = load()
        if roots:
            data["roots"] = _roots(roots)
            known = {r["path"]: r["name"] for r in data["roots"]}
            data["workspaces"] = {key: dict(row, name=known.get(key) or row["name"])
                                  for key, row in data["workspaces"].items() if key in known or not row["auto"]}
        if pool is not None:
            data["pool"] = [v for v in pool if isinstance(v, str) and v]
        rows, data["workspaces"] = data["workspaces"], {}
        again = []
        main_kept = False
        for key, row in rows.items():
            data["workspaces"][key] = row
            if row["auto"]:
                if row["voice"] in data["pool"] or (not row["voice"] and not main_kept):
                    main_kept = main_kept or not row["voice"]
                else:
                    again.append(key)
        for key in again:
            _pick_again(data, key)
        for cwd in seen:
            root = _root_for(data, cwd)
            if root:
                _learn(data, root)
        _save(data)


def _pick_again(data, key):
    row = data["workspaces"][key]
    row["voice"] = "\0"  # its old voice does not count as used
    row["voice"] = _choose(data)


def choose(key, voice):
    """The user's choice for one workspace: "auto", "main" or a voice id. Takes the lock."""
    with store.state_lock():
        data = load()
        row = data["workspaces"].get(key)
        if row is None:
            return False
        row["auto"] = voice == "auto"
        if row["auto"]:
            _pick_again(data, key)
        else:
            row["voice"] = "" if voice == "main" else voice
        _save(data)
        return True


def assigned(state):
    """Voices in use by the workspaces Orca lists; none while the setting is off."""
    if not state.get("workspace_voices", False):
        return []
    data = load()
    paths = {r["path"] for r in data["roots"]}
    disabled = state.get("disabled_voices", [])
    return list(dict.fromkeys(row["voice"] for key, row in data["workspaces"].items()
                              if row["voice"] and key in paths and not (isinstance(disabled, list) and row["voice"] in disabled)))
