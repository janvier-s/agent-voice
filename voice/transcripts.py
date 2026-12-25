"""Read agent transcripts and decide whether a Stop event came from a background run."""
import json
import os
import re

import technical

_FENCE = re.compile(r"```.*?(?:```|\Z)", re.DOTALL)
_TILDE = re.compile(r"~~~.*?(?:~~~|\Z)", re.DOTALL)
CODE_MENTION = technical.CODE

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


def _short_code(match, read_links=False, read_technical=True):
    """Inline code: a path becomes its file name, an ID is dropped, long code gets a mention."""
    code = match.group(1).strip()
    if not code:
        return " "
    if _PATH.fullmatch(code):
        return _file_name(code)
    if not read_links and re.fullmatch(r"[\w.:/-]+", code) and _strip_ids(code).strip(" :/") == "":
        return "\x04"
    if len(code) > 40 or len(code.split()) > 4:
        return "code" if read_technical else technical.inline_mention(code)
    return code


_WORKER_DONE = re.compile(r"^(?:────|----) From:[^\n]*\(worker_done\)", re.IGNORECASE)


def is_bot_message(text):
    """Agent mail, as Orca delivers it from one agent to another."""
    text = str(text or "").lstrip()
    return text.startswith(("──── From:", "---- From:")) or "[Agent mail." in text


def is_worker_done_message(text):
    """A dispatched worker's completion notice waking the coordinator to report to the user."""
    return bool(_WORKER_DONE.match(str(text or "").lstrip()))


def is_bot_turn(data):
    """A turn between bots: flagged by the Orca worker (agent mail, "Look around"), or started by agent mail.
    A worker_done wakeup prompts the coordinator to report back to the user, so it is read aloud."""
    if data.get("botTurn") is True:
        return True
    user_in = data.get("lastUserInput") or data.get("last_user_input") or ""
    return is_bot_message(user_in) and not is_worker_done_message(user_in)


# Tables: heard as a short mention by default ("A table with 3 rows."), or row by row as
# comma separated cells (header left out) with "Read tables aloud". Pipes, dashes and box
# characters are never read.
_PIPE_RULE = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$")
_BOX_RULE = re.compile(r"^\s*[+\-=_:|\u2500-\u257f\s]+$")
_BOX_BAR = "|\u2502\u2503\u2551"
_HTML_TABLE = re.compile(r"<table\b.*?</table\s*>", re.IGNORECASE | re.DOTALL)
_HTML_ROW = re.compile(r"<tr\b.*?(?:</tr\s*>|(?=<tr\b)|\Z)", re.IGNORECASE | re.DOTALL)
_HTML_CELL = re.compile(r"<t([dh])\b[^>]*>(.*?)(?:</t[dh]\s*>|(?=<t[dh]\b)|\Z)", re.IGNORECASE | re.DOTALL)


def _pipe_cells(line):
    line = line.strip()
    if line[:1] in _BOX_BAR:
        line = line[1:]
    if line[-1:] in _BOX_BAR:
        line = line[:-1]
    return [c.strip() for c in re.split("[" + re.escape(_BOX_BAR) + "]", line)]


def _is_box_rule(line):
    """A border line: dashes, pluses, box drawing characters, with at least a few of them."""
    return bool(_BOX_RULE.match(line)) and len(re.findall(r"[-=_\u2500-\u257f]", line)) >= 3


def _is_pipe_row(line):
    stripped = line.strip()
    return stripped.count("|") + sum(stripped.count(c) for c in _BOX_BAR[1:]) >= 1 and stripped[:1] in _BOX_BAR \
        or stripped.count("|") >= 2


def _columns(line):
    """Cells of a tab- or space-aligned row (two or more spaces between cells)."""
    line = line.strip()
    if "\t" in line:
        return [c.strip() for c in line.split("\t") if c.strip()]
    return [c.strip() for c in re.split(r" {2,}", line) if c.strip()]


def _table_text(header, rows, read_tables):
    rows = [r for r in rows if any(c.strip(" -\u2013\u2014") for c in r)]
    if not read_tables:
        n = len(rows)
        return f"A table with {n} row{'' if n == 1 else 's'}." if n else ""
    spoken = []
    for row in rows:
        cells = [re.sub(r"\s+", " ", c).strip() for c in row]
        cells = [c for c in cells if c and c.strip(" -\u2013\u2014")]
        if cells:
            spoken.append(", ".join(c.rstrip(".") for c in cells) + ".")
    return "\n".join(spoken)


def _tables_in_lines(lines, read_tables):
    out = []
    i = 0
    n = len(lines)
    while i < n:
        line = lines[i]
        # Pipe table: a header row, a --- rule, then rows. Without a rule, three or more rows
        # that start or end with a bar (ASCII or box drawing tables) also count.
        if _is_pipe_row(line) and i + 1 < n and _PIPE_RULE.match(lines[i + 1]) and "|" in lines[i + 1] + line:
            rows = []
            j = i + 2
            while j < n and lines[j].strip() and (_is_pipe_row(lines[j]) or _is_box_rule(lines[j])):
                if not _is_box_rule(lines[j]):
                    rows.append(_pipe_cells(lines[j]))
                j += 1
            out.append(_table_text(_pipe_cells(line), rows, read_tables))
            i = j
            continue
        if _is_box_rule(line) or (line.strip()[:1] in _BOX_BAR and _is_pipe_row(line)):
            j = i
            block = []
            while j < n and lines[j].strip() and (_is_box_rule(lines[j]) or (lines[j].strip()[:1] in _BOX_BAR and _is_pipe_row(lines[j]))):
                block.append(lines[j])
                j += 1
            rows = [_pipe_cells(b) for b in block if not _is_box_rule(b)]
            rules = [b for b in block if _is_box_rule(b)]
            if rows and (rules or len(rows) >= 3) and len(block) >= 2:
                # A rule right after the first row marks it as the header.
                header_rule = len(block) > 1 and not _is_box_rule(block[0]) and _is_box_rule(block[1]) or \
                    len(block) > 2 and _is_box_rule(block[0]) and _is_box_rule(block[2])
                out.append(_table_text(rows[0], rows[1:] if header_rule else rows, read_tables))
                i = j
                continue
        # Tab or space aligned columns: three or more lines (two with tabs) of the same number
        # of cells, at least two each.
        cols = _columns(line) if ("\t" in line or re.search(r"\S {2,}\S.* {2,}\S|\S {2,}\S", line.strip())) else []
        if len(cols) >= 2:
            j = i
            block = []
            while j < n and lines[j].strip():
                c = _columns(lines[j])
                if len(c) != len(cols) or not ("\t" in lines[j] or re.search(r"\S {2,}\S", lines[j].strip())):
                    break
                block.append(c)
                j += 1
            tabs = "\t" in line
            if len(block) >= (2 if tabs else 3) and (tabs or len(cols) >= 2 and all(len(" ".join(b)) < 160 for b in block)):
                out.append(_table_text(block[0], block[1:], read_tables))
                i = j
                continue
        out.append(line)
        i += 1
    return out


def _html_tables(text, read_tables):
    def table(match):
        rows = []
        header = None
        for row in _HTML_ROW.findall(match.group(0)):
            cells = _HTML_CELL.findall(row)
            if not cells:
                continue
            values = [re.sub(r"<[^>]+>", " ", c[1]).strip() for c in cells]
            if header is None and all(kind.lower() == "h" for kind, _ in cells):
                header = values
                continue
            rows.append(values)
        return "\n" + _table_text(header or [], rows, read_tables) + "\n"
    return _HTML_TABLE.sub(table, text)


def spoken_tables(md, read_tables=False):
    """Replace tables outside code blocks with a mention, or with their rows read as cells."""
    parts = re.split(r"(```.*?(?:```|\Z)|~~~.*?(?:~~~|\Z))", md, flags=re.DOTALL)
    for k in range(0, len(parts), 2):  # even parts are outside code blocks
        text = _html_tables(parts[k], read_tables)
        parts[k] = "\n".join(_tables_in_lines(text.split("\n"), read_tables))
    return "".join(parts)


def to_prose(md, keep_code=False, read_links=False, read_tables=False, read_technical=True):
    """Make markdown speakable. Code gets a short mention, paths are cut to their file name,
    and links, commit hashes, IDs, arrows and emoji are left out (links and IDs stay when
    `read_links`). A line holding only links or files, or only links to a local page, is skipped.
    Tables become a short mention, or their rows when `read_tables`.
    Without `read_technical`, command output, diffs, file lists and config become a short mention
    too. Secrets, long random strings and markdown clutter are always left out."""
    md = technical.strip_clutter(technical.strip_secrets(md))
    if not read_technical and not keep_code:
        md = technical.mention_blocks(md)
    md = spoken_tables(md, read_tables)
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
        t = re.sub(r"`([^`\n]*)`", lambda m: _short_code(m, read_links, read_technical), t)
    t = re.sub(r"(?m)^[\s|:\-]+$", "", t)
    t = technical.SEPARATOR.sub("", t)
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
    t = re.sub(r"[ \t\x04]+", " ", t)
    t = re.sub(r"(?m)^[ \t,;:]+$", "", t)
    t = re.sub(r"\n{2,}", "\n", t.strip())
    return "\n".join(technical.collapse([line.strip() for line in t.split("\n")])).strip()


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
