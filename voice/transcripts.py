"""Read agent transcripts and decide whether a Stop event came from a background run."""
import json
import os
import re

_FENCE = re.compile(r"```.*?```", re.DOTALL)
_TILDE = re.compile(r"~~~.*?~~~", re.DOTALL)


def to_prose(md, keep_code=False):
    """Strip markdown down to speakable prose: drop code, paths, URLs, markup."""
    if keep_code:
        t = re.sub(r"```[^\n]*\n?", " ", md)
        t = t.replace("```", " ")
        t = re.sub(r"~~~[^\n]*\n?", " ", t).replace("~~~", " ")
    else:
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


def _records(transcript_path):
    """Parsed JSONL objects, oldest first; unreadable files and bad lines are skipped."""
    try:
        with open(transcript_path, "r", encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except OSError:
        return []
    records = []
    for line in lines:
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if isinstance(obj, dict):
            records.append(obj)
    return records


def _joined_text(content, types):
    """Text of a string or a list of typed content blocks."""
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts = [b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") in types]
        return "\n".join(p for p in parts if p).strip()
    return ""


def _message_content(obj, role):
    """Content of a Claude (`type: user|assistant`) or Codex (`response_item`) message."""
    if obj.get("type") == role:
        return (obj.get("message") or {}).get("content")
    if obj.get("type") == "response_item":
        payload = obj.get("payload") or {}
        if payload.get("type") == "message" and payload.get("role") == role:
            return payload.get("content") or []
    return None


_USER_TYPES = ("text", "input_text", "output_text")


def last_claude_text(transcript_path):
    """Most recent assistant text from a Claude Code JSONL."""
    for obj in reversed(_records(transcript_path)):
        if obj.get("type") == "assistant":
            text = _joined_text((obj.get("message") or {}).get("content"), ("text",))
            if text:
                return text
    return ""


def last_agy_text(transcript_path):
    """Most recent final reply from an Antigravity transcript.jsonl."""
    for obj in reversed(_records(transcript_path)):
        content = obj.get("content")
        if obj.get("type") == "PLANNER_RESPONSE" and isinstance(content, str) and content.strip():
            return content.strip()
    return ""


def last_codex_text(transcript_path):
    """Most recent assistant message from a Codex session JSONL."""
    for obj in reversed(_records(transcript_path)):
        if obj.get("type") == "response_item":
            text = _joined_text(_message_content(obj, "assistant"), ("output_text", "text"))
            if text:
                return text
    return ""


# Harness notices sent as user turns (<background-result ...>, <task-notification>, ...).
_MACHINE_TEXT = re.compile(
    r"^(?:<[a-z][\w-]*(?:[\s>]|/>)|Base directory for this skill:|This session is being continued from a previous conversation)",
    re.IGNORECASE,
)


def last_user_text(transcript_path):
    """Latest human prompt from a Claude or Codex JSONL."""
    for obj in reversed(_records(transcript_path)):
        if obj.get("isMeta") or obj.get("sourceToolUseID"):
            continue  # skill text, hook output and other harness turns: nothing the user typed
        text = _joined_text(_message_content(obj, "user"), _USER_TYPES)
        if text and not _MACHINE_TEXT.match(text.strip()):
            return text
    return ""


def transcript_user_text(transcript_path):
    """All user-authored text, lowercased, so markers in assistant replies never match."""
    parts = [_joined_text(_message_content(obj, "user"), _USER_TYPES) for obj in _records(transcript_path)]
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
