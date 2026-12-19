"""Read agent transcripts and decide whether a Stop event came from a background run."""
import json
import os
import re

_FENCE = re.compile(r"```.*?(?:```|\Z)", re.DOTALL)
_TILDE = re.compile(r"~~~.*?(?:~~~|\Z)", re.DOTALL)
CODE_MENTION = "Code block."

# Spoken-text cleanup: links, commit hashes, IDs, arrows and emoji are noise when heard.
_URL = r"(?:https?|ftp)://[^\s<>()\[\]]+(?:\([^\s<>()]*\)[^\s<>()\[\]]*)*"
_MD_LINK = re.compile(r"(?<!!)\[([^\]\n]*)\]\(\s*<?([^)\s>]*)>?(?:\s+\"[^\"]*\")?\s*\)")
_AUTOLINK = re.compile(r"<((?:https?|ftp|file)://[^>\s]+)>")
_BARE_URL = re.compile(r"(?<![\w/])(?:" + _URL + r"|file://[^\s<>()\[\]]+|www\.[^\s<>()\[\]]+)")
# A host and port with no scheme, as dev servers print them (localhost:3000, 127.0.0.1:8080/x).
_BARE_LOCAL = re.compile(
    r"(?<![\w./:@-])(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}"
    r"|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|[\w-]+(?:\.[\w-]+)*\.(?:local|lan|home\.arpa|internal)):\d{2,5}"
    r"(?:/[^\s]*)?",
    re.IGNORECASE,
)
_LOCAL_HOST = re.compile(
    r"^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[?::1\]?|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}"
    r"|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|.+\.(?:local|lan|home\.arpa|internal)|localhost\..+)$",
    re.IGNORECASE,
)
# Paths: rooted (/a/b, ~/a, ./a, ../a), Windows (C:\a\b) or relative with a file extension or
# two or more slashes. A trailing :line or :line:col goes too. "and/or" or "TCP/IP" never match.
_PATH = re.compile(
    r"(?<![\w/.:@~\\-])(?:"
    r"(?:~|\.{1,2})?(?:/[\w.@+~-]+)+/?"
    r"|[A-Za-z]:\\(?:[\w.@+~ -]+\\)*[\w.@+~-]+"
    r"|[\w.@+-]+(?:/[\w.@+-]+){2,}/?"
    r"|[\w.@+-]+/(?:[\w.@+-]+/)*[\w@+-]+\.[A-Za-z][\w]{0,7}"
    r")(?::\d+(?::\d+)?)?(?![\w/\\])"
)
_UUID = re.compile(
    r"(?:\b[A-Za-z][\w-]*[:=]\s?)?\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b"
)
# Commit hashes and hex IDs: 7 or more hex digits mixing letters and digits.
# IDs stand alone: never the tail of a hyphenated or dotted name ("52.03-video-controls").
_ALONE = r"(?<![\w.-])"
_END = r"(?![\w-]|\.\w)"
_HEX_ID = re.compile(_ALONE + r"(?:(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}|(?=[0-9A-F]*\d)(?=[0-9A-F]*[A-F])[0-9A-F]{7,64})" + _END)
# Prefixed IDs (task_a80ae1a39ab4, msg_f5845d2c20a6) and long random tokens.
_PREFIXED_ID = re.compile(_ALONE + r"[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*[_-](?=[a-z]*\d)(?=\d*[a-z])[a-z0-9]{6,}" + _END)
_RANDOM_TOKEN = re.compile(_ALONE + r"[A-Za-z0-9_-]{20,}" + _END)


def _random_id(match):
    """Long tokens are IDs only when a part of them is a random-looking mix of letters and
    digits; a long hyphenated name such as 03-instagram-video-controls is read."""
    for part in re.split(r"[-_]", match.group(0)):
        if len(part) >= 12 and len(re.findall(r"\d", part)) >= 3 and re.search(r"[A-Za-z]", part):
            return True
    return False
_ARROW = re.compile(r"\s*(?:<-+>|<=+>|-{1,2}>|={1,2}>|<-{1,2}(?!-)|[\u2190-\u21ff\u27f0-\u27ff\u2900-\u297f\u2794-\u27bf\u2b05-\u2b07\u2b60-\u2bff])\s*")
_EMOJI = re.compile(
    "[\U0001f000-\U0001faff\U0001fc00-\U0001ffff\u2600-\u27bf\u2b00-\u2b5f\u2300-\u23ff\u2190-\u21ff"
    "\u3030\u303d\u3297\u3299\u00a9\u00ae\u2122\u2139\u24c2\ufe0e\ufe0f\u200d\u20e3\U000e0020-\U000e007f]+"
)
# Words that only point at a link ("open", "view", "click here") and say nothing on their own.
_LINK_FILLER = {
    "open", "opens", "view", "views", "see", "click", "tap", "visit", "go", "to", "here", "there", "this",
    "that", "it", "link", "links", "url", "page", "the", "a", "an", "in", "on", "at", "browser", "new", "tab",
    "show", "more", "details", "source", "preview", "file", "files", "and", "or", "via", "from", "for", "is",
    "running", "available", "served", "local", "localhost", "now", "live", "or", "your",
}


def _host(url):
    """Host of an absolute or scheme-less URL, lowercased, without credentials or port."""
    rest = re.sub(r"^[a-z][\w+.-]*://", "", url.strip(), flags=re.IGNORECASE)
    host = re.split(r"[/?#]", rest, maxsplit=1)[0].rsplit("@", 1)[-1]
    if host.startswith("["):
        return host[1:host.find("]")] if "]" in host else host
    return host.split(":", 1)[0].lower()


def is_local_url(url):
    """True for a page on this computer or the home network (localhost, 127.x, 10.x, 192.168.x, *.local, *.lan)."""
    url = url.strip()
    if url.lower().startswith("file:"):
        return True
    return bool(_LOCAL_HOST.match(_host(url)))


def _spoken_url(url):
    """What a link's address sounds like when links are read: host and path, no scheme or query."""
    rest = re.sub(r"^[a-z][\w+.-]*://(?:www\.)?|^www\.", "", url.strip(), flags=re.IGNORECASE)
    return re.split(r"[?#]", rest, maxsplit=1)[0].rstrip("/.,")


def _file_name(path):
    """The last part of a path, without a :line suffix."""
    path = re.sub(r"(?::\d+){1,2}$", "", path.strip())
    parts = [p for p in re.split(r"[/\\]", path) if p and p not in (".", "..", "~")]
    return parts[-1] if parts else ""


def _is_pathlike(text):
    text = text.strip()
    return bool(text) and bool(_PATH.fullmatch(text) or re.fullmatch(r"[\w.-]+\.[A-Za-z]\w{0,7}", text) and not
                re.fullmatch(r"[A-Za-z]{2,}\.[A-Za-z]{2,}", text) or re.fullmatch(r"[\w-]+\.(?:md|txt|json|ts|tsx|js|py|sh|yml|yaml|toml|lock|html|css)", text))


def _says_something(words):
    tokens = re.findall(r"[\w'#]+", words.lower())
    return any(t not in _LINK_FILLER for t in tokens)


def _strip_ids(text, mark=" "):
    text = _UUID.sub(mark, text)
    text = _PREFIXED_ID.sub(mark, text)
    text = _RANDOM_TOKEN.sub(lambda m: mark if _random_id(m) else m.group(0), text)
    return _HEX_ID.sub(mark, text)


def _tidy(line):
    # \x04 marks something left out; a word that only introduced it goes too ("as 499ec3d").
    line = re.sub(r"(?i)(?:\s+(?:as|at|via|from|in|on|see|of))?\s*\x04(?:\s*\x04)*", " ", line)
    line = re.sub(r"[(\[]\s*[^\w\s()\[\]]{0,3}\s*[)\]]", " ", line)  # brackets left with no words: "(/)", "( , )"
    line = re.sub(r"[ \t]+", " ", line)
    line = re.sub(r"\s+([,.;:!?)])(?=\W|$)", r"\1", line)  # never ".gitignore" onto the word before
    line = re.sub(r"([,;:])(?:\s*[,;:])+", r"\1", line)
    line = re.sub(r"[,;:]+([.!?])", r"\1", line)
    line = re.sub(r"^[\s,;:]+|[\s,;]+$", "", line)
    return line.strip()


def _speak_line(line, read_links):
    """One line made speakable, or "" when it holds nothing worth hearing."""
    spans = []  # (spoken text, address or None for a file name)

    def token(spoken, url):
        spans.append((spoken, url))
        return f"\x02{len(spans) - 1}\x03"

    def keep_link(text, url):
        url = url.strip()
        words = text.strip()
        if not words or words == url or _BARE_URL.fullmatch(words) or _is_pathlike(words) or not _says_something(words):
            words = ""
        if words:
            return token(words, url)
        local_file = url.lower().startswith("file:") or (
            url and not re.match(r"^[a-z][\w+.-]*:", url, re.I) and not url.startswith("#") and not _BARE_LOCAL.fullmatch(url)
            and not url.lower().startswith("www."))
        if local_file:
            return token("", None)  # a link to a file reads as nothing: the line keeps its words
        if read_links and url and not url.startswith("#"):
            return token(_spoken_url(url), url)
        return token("", url)

    line = _MD_LINK.sub(lambda m: keep_link(m.group(1), m.group(2)), line)
    line = _AUTOLINK.sub(lambda m: keep_link("", m.group(1)), line)
    line = re.sub(r"</?[a-z][\w-]*(?:\s[^<>\n]*)?/?>", " ", line)  # inline HTML tags

    def bare(match):
        url = match.group(0).rstrip(".,;:!?'\"")
        return keep_link("", url) + match.group(0)[len(url):]

    line = _BARE_URL.sub(bare, line)
    line = _BARE_LOCAL.sub(bare, line)
    line = _PATH.sub(lambda m: token(_file_name(m.group(0)), None) if _file_name(m.group(0)) else m.group(0), line)
    if not read_links:
        line = _strip_ids(line, "\x04")
    line = _ARROW.sub(", ", line)
    line = _EMOJI.sub(" ", line)

    # What the line says once links and file names are taken out.
    rest = re.sub(r"\x02\d+\x03|\x04", " ", line)
    rest = re.sub(r"^\s*(?:[-*+]|\d+[.)])\s+", " ", rest)
    empty = not _says_something(rest) and not re.search(r"\d", rest)
    label_only = bool(re.fullmatch(r"[\w' ]{1,30}:", rest.strip())) and len(rest.split()) <= 3
    links = [url for _, url in spans if url is not None]
    if links and all(is_local_url(url) for url in links) and (empty or label_only):
        return ""  # only links to a page on this computer or the home network
    if (empty or (label_only and links)) and not any(spoken for spoken, url in spans if url is not None):
        return ""  # only links or files
    line = re.sub(r"\x02(\d+)\x03", lambda m: spans[int(m.group(1))][0] or "\x04", line)
    return _tidy(line)


def _short_code(match, read_links=False):
    """Inline code: a path becomes its file name, an ID is dropped, long code gets a mention."""
    code = match.group(1).strip()
    if not code:
        return " "
    if _PATH.fullmatch(code):
        return _file_name(code)
    if not read_links and re.fullmatch(r"[\w.:/-]+", code) and _strip_ids(code).strip(" :/") == "":
        return "\x04"
    if len(code) > 40 or len(code.split()) > 4:
        return "code"
    return code


def is_bot_message(text):
    """Agent mail, as Orca delivers it from one agent to another."""
    text = str(text or "").lstrip()
    return text.startswith(("──── From:", "---- From:")) or "[Agent mail." in text


def is_bot_turn(data):
    """A turn between bots: flagged by the Orca worker (agent mail, "Look around"), or started by agent mail."""
    if data.get("botTurn") is True:
        return True
    return is_bot_message(data.get("lastUserInput") or data.get("last_user_input") or "")


def to_prose(md, keep_code=False, read_links=False):
    """Make markdown speakable. Code gets a short mention, paths are cut to their file name,
    and links, commit hashes, IDs, arrows and emoji are left out (links and IDs stay when
    `read_links`). A line holding only links or files, or only links to a local page, is skipped."""
    if keep_code:
        t = re.sub(r"```[^\n]*\n?", " ", md)
        t = t.replace("```", " ")
        t = re.sub(r"~~~[^\n]*\n?", " ", t).replace("~~~", " ")
    else:
        t = _FENCE.sub("\n" + CODE_MENTION + "\n", md)
        t = _TILDE.sub("\n" + CODE_MENTION + "\n", t)
    t = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", t)
    if keep_code:
        t = re.sub(r"`([^`]*)`", r"\1", t)
    else:
        t = re.sub(r"`([^`\n]*)`", lambda m: _short_code(m, read_links), t)
    t = re.sub(r"(?m)^[\s|:\-]+$", "", t)
    t = t.replace("|", ", ")
    t = re.sub(r"(?m)^\s{0,3}#{1,6}\s*", "", t)
    t = re.sub(r"(?m)^\s*>\s?", "", t)
    if not keep_code:
        t = "\n".join(_speak_line(line, read_links) for line in t.split("\n"))
    else:
        t = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", t)
        t = re.sub(r"https?://\S+", " ", t)
    t = re.sub(r"(?m)^\s*[-*+]\s+", "", t)
    t = re.sub(r"(?m)^\s*\d+\.\s+", "", t)
    t = re.sub(r"(?<![\w.])[*_~#]{1,3}|[*_~#]{1,3}(?![\w])", "", t)
    t = re.sub(r"[ \t]+", " ", t)
    t = re.sub(r"(?m)^[ \t,;:]+$", "", t)
    t = re.sub(r"\n{2,}", "\n", t.strip())
    lines = t.split("\n")
    # Collapse runs of code mentions into one.
    out = []
    for line in lines:
        line = line.strip()
        if line == CODE_MENTION and out and out[-1] == CODE_MENTION:
            continue
        out.append(line)
    return "\n".join(out).strip()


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
