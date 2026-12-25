"""What is never worth hearing in an agent reply.

Always left out: secrets, long random strings and markdown clutter (`strip_secrets`,
`strip_clutter`). With "Read technical output" off, command output, diffs, file lists and
config are replaced by a short mention (`mention_blocks`). Detection is deliberately strict:
a line has to look like a machine wrote it, so prose with numbers or code words is kept.
"""
import json
import re

LEFT_OUT = "\x04"  # transcripts._tidy closes the gap this mark leaves
OUTPUT = "Some command output."
DIFF = "A diff."
JSON = "Some JSON."
YAML = "Some YAML."
CONFIG = "Some config."
CODE = "Code block."

_FENCED = re.compile(r"(```.*?(?:```|\Z)|~~~.*?(?:~~~|\Z))", re.DOTALL)
_FILES_MENTION = re.compile(r"A list of (\d+) files?\.")


def files_mention(n):
    return f"A list of {n} file{'' if n == 1 else 's'}."


# --- Secrets -------------------------------------------------------------------------------

_KEY_BLOCK = re.compile(
    r"-----BEGIN [A-Z0-9 ]+-----(?:(?:(?!-----BEGIN )[\s\S]){0,20000}?-----END [A-Z0-9 ]+-----"
    r"|(?:\s*[A-Za-z0-9+/=]{16,}(?=\s|\Z))*)"
)
_KNOWN_TOKEN = re.compile(
    r"(?<![A-Za-z0-9])(?:"
    r"(?:sk|pk|rk)[-_](?:[A-Za-z]+[-_])*[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_\w{16,}"
    r"|glpat-[\w-]{16,}|xox[abeoprs]-[\w-]{10,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}"
    r"|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{30,}|eyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?"
    r")(?![A-Za-z0-9])"
)
_BEARER = re.compile(r"(?i)\b(Bearer|Basic)\s+(?=[\w.~+/-]*\d)[\w.~+/-]{16,}=*")
_SECRET_VALUE = re.compile(
    r"(?i)((?:api[_-]?key|access[_-]?key|private[_-]?key|secret|token|passw(?:or)?d|passphrase|credential)[\w-]{0,40}[\"'`]?)"
    r"(\s*=\s*|\s*:\s+|:(?=[\"']))([\"']?)([^\s\"'`,;)]{6,})"
)
_LONG_HEX = re.compile(r"(?<![A-Za-z0-9])(?:0x)?(?=[0-9a-fA-F]*\d)(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]{32,}(?![A-Za-z0-9])")
_LONG_RANDOM = re.compile(r"(?<![A-Za-z0-9+/_.~-])[A-Za-z0-9+/_-]{32,}={0,2}(?![A-Za-z0-9+/_=-])")


def _secret_value(match):
    name, sep, quote, value = match.groups()
    bare = value.rstrip(".!?")
    digit = re.search(r"\d", bare)
    if "\x04" in bare or "://" in bare or bare[:1] in "/~.$<{([" or not re.search(r"[A-Za-z]", bare):
        return match.group(0)
    if not (digit or ("=" in sep and len(bare) >= 12)) or (":" in sep and len(bare) < 8):
        return match.group(0)
    return name + ("" if "=" in sep and not quote else sep) + quote + LEFT_OUT + value[len(bare):]


def _random_string(match):
    """Base64 and similar: a long stretch mixing both cases with several runs of digits.
    Paths and hyphenated names have no such stretch."""
    for part in re.split(r"[/_-]", match.group(0)):
        if len(part) >= 20 and re.search(r"[a-z]", part) and re.search(r"[A-Z]", part) and len(re.findall(r"\d+", part)) >= 3:
            return LEFT_OUT
    return match.group(0)


def strip_secrets(text):
    """Leave out keys, tokens, passwords and long hex or base64, inside code too."""
    text = _KEY_BLOCK.sub(LEFT_OUT, text)
    text = _KNOWN_TOKEN.sub(LEFT_OUT, text)
    text = _BEARER.sub(lambda m: m.group(1) + " " + LEFT_OUT, text)
    text = _SECRET_VALUE.sub(_secret_value, text)
    text = _LONG_HEX.sub(LEFT_OUT, text)
    return _LONG_RANDOM.sub(_random_string, text)


# --- Markdown clutter ----------------------------------------------------------------------

_COMMENT = re.compile(r"<!--.*?-->", re.DOTALL)
_ATTRS = r"\{(?:[^}\"'\n]|\"(?:\\.|[^\"\n])*\"|'(?:\\.|[^'\n])*')*\}"
_DIRECTIVE_LINE = re.compile(
    rf"(?m)^[ \t]*(?::{{2,3}}[A-Za-z][\w-]*(?:\[[^\]\n]*\])?(?:{_ATTRS})?|:{{3,}})[ \t]*$"
)
_DIRECTIVE_INLINE = re.compile(
    r"(?<![\w:])::[A-Za-z][\w-]*(?:\[[^\]\n]*\])?"
    r"\{(?:[^}\"'\n]|\"(?:\\.|[^\"\n])*\"|'(?:\\.|[^'\n])*')*="
    r"(?:[^}\"'\n]|\"(?:\\.|[^\"\n])*\"|'(?:\\.|[^'\n])*')*\}"
)
_TRAILER = re.compile(
    r"(?im)^[\s>*`-]*(?:Co-Authored-By:.*|(?:Signed-off|Reviewed|Acked|Tested|Reported|Suggested)-by:.*@.*"
    r"|Change-Id:\s*I[0-9a-f]{8,}.*|(?:\U0001f916\s*)?Generated with \[?Claude Code\b.*)$"
)
_CHECKBOX = re.compile(r"(?m)^(\s*(?:>\s*)?(?:[-*+]|\d+[.)])\s+)\[[ xX~-]\]\s+")
SEPARATOR = re.compile(r"(?m)^[ \t]*([-*_=\u2500\u2501\u2550])(?:[ \t]*\1){2,}[ \t]*$")


def outside_code(text, change):
    parts = _FENCED.split(text)
    parts[::2] = [change(part) for part in parts[::2]]
    return "".join(parts)


def strip_clutter(text):
    """Leave out HTML comments, directives, commit trailers and checkbox markers outside code blocks."""
    def clean(part):
        part = _COMMENT.sub(" ", part)
        part = _DIRECTIVE_LINE.sub("", part)
        part = _DIRECTIVE_INLINE.sub(" ", part)
        part = _TRAILER.sub("", part)
        return _CHECKBOX.sub(r"\1", part)
    return outside_code(text, clean)


# --- Files ---------------------------------------------------------------------------------

_ITEM = re.compile(r"^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:(?:[MADRCU]{1,2}|\?\?|!!|modified:|new file:|deleted:|renamed:)\s+)?")
_FILE_NOTE = re.compile(
    r"\s+(?:\((?:new|added|modified|changed|updated|deleted|removed|renamed)\)|\(?\+\d+[ ,/]*[-\u2212]\d+\)?)$", re.IGNORECASE)
_FILE = re.compile(
    r"(?:(?:~|\.{1,2})?/|[A-Za-z]:\\)?(?:[\w.@+()\[\]-]+[/\\])*(?:[\w@+-][\w.@+-]*\.[A-Za-z]\w{0,9}|\.[A-Za-z][\w.-]+)(?::\d+(?:[:-]\d+)?)?")
_FOLDER = re.compile(r"(?:[\w.@+-]+/)+|(?:~|\.{1,2}|/(?:Users|home|etc|var|opt|usr|tmp|private|mnt|srv))(?:/[\w.@+-]+)+/?")
# Products and sites, not files: Node.js, example.com.
_NOT_FILE = re.compile(r"[A-Z][a-z]*\.js|[\w.-]+\.(?:com|org|net|io|dev|app|ai)|(?:[A-Za-z]\.)+[A-Za-z]")


def _is_file(text):
    text = text.strip().strip("`*").strip()
    link = re.fullmatch(r"\[[^\]]+\]\(([^)\s]+)\)", text)
    if link:
        text = link.group(1)
    if "://" in text or _NOT_FILE.fullmatch(text):
        return False
    return bool(_FILE.fullmatch(text) or _FOLDER.fullmatch(text))


def _is_file_line(line):
    return _is_file(_FILE_NOTE.sub("", _ITEM.sub("", line).rstrip()))


def _run(lines, i, matches):
    """End of the run of matching lines from i (blank lines inside it allowed), and its size."""
    end, count = i, 0
    for j in range(i, len(lines)):
        if matches(lines[j]):
            end, count = j + 1, count + 1
        elif lines[j].strip():
            break
    return end, count


def _files(lines, i):
    end, count = _run(lines, i, _is_file_line)
    if count >= 2:
        return end, files_mention(count)
    # One line naming nothing but files: "Changed: a.ts, b.ts, c.ts"
    label = re.match(r"^\s*(?:[-*+]\s+)?(?:[A-Za-z][\w ]{0,30}:\s+)?", lines[i]).group(0)
    names = lines[i][len(label):].strip().rstrip(".").split(",")
    if len(names) >= 3 and all(_is_file(name) for name in names):
        mention = files_mention(len(names))
        return i + 1, label + mention[0].lower() + mention[1:] if label.strip(" -*+") else mention
    return i, ""


_BRANCH = re.compile(r"^([\s\u2502|]*)(?:[\u251c\u2514\u2570]\u2500*|\|--|`--|\+--)\s*(\S.*)$")
_TREE_TOTAL = re.compile(r"^\s*\d+ director(?:y|ies)(?:, \d+ files?)?\s*$")


def _tree(lines, i):
    start = i
    if re.fullmatch(r"\s*(?:\.|[\w.@~/+-]+/?)\s*", lines[i]) and i + 1 < len(lines) and _BRANCH.match(lines[i + 1]):
        start = i + 1
    elif not _BRANCH.match(lines[i]):
        return i, ""
    end, entries = start, []
    while end < len(lines) and (_BRANCH.match(lines[end]) or re.fullmatch(r"[\s\u2502|]*[\u2502|]\s*", lines[end])):
        branch = _BRANCH.match(lines[end])
        if branch:
            entries.append((len(branch.group(1)), re.split(r"\s+(?:#|\u2190|<-|\()|\s{2,}", branch.group(2))[0].strip()))
        end += 1
    # A box-drawing table's borders also start with a corner; a tree entry starts with a name.
    if len(entries) < 2 or not all(re.match(r"[\w.@`*\[]", name) for _, name in entries):
        return i, ""
    files = sum(1 for k, (depth, name) in enumerate(entries)
                if not name.endswith("/") and not (k + 1 < len(entries) and entries[k + 1][0] > depth))
    after = end
    while after < len(lines) and not lines[after].strip():
        after += 1
    if after < len(lines) and _TREE_TOTAL.match(lines[after]):
        end = after + 1
    return end, files_mention(files or len(entries))


# --- Diffs ---------------------------------------------------------------------------------

_DIFF_START = re.compile(r"^(?:diff --git |@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@|Index: \S+$)")
_DIFF_BODY = re.compile(
    r"^(?:[ +\-\\]|@@ |diff --git |index [0-9a-f]+\.\.|(?:new|deleted) file mode|(?:old|new) mode|similarity index|rename (?:from|to)|Binary files )")
_STAT = re.compile(
    r"^\s*(?:\S.*\s\|\s+(?:\d+ [+-]+|0|Bin(?: .*)?)|\d+ files? changed(?:, \d+ insertions?\(\+\))?(?:, \d+ deletions?\(-\))?\.?"
    r"|(?:create|delete) mode \d{6} .*|rename .* \(\d+%\)|\d+\t\d+\t\S+)\s*$")


def _diff(lines, i):
    n = len(lines)
    if _DIFF_START.match(lines[i]) or (lines[i].startswith("--- ") and i + 1 < n and lines[i + 1].startswith("+++ ")):
        j = i + 1
        while j < n:
            if _DIFF_BODY.match(lines[j]):
                j += 1
            elif not lines[j].strip() and j + 1 < n and re.match(r"^(?: \S|  |\+|@@ |diff --git )", lines[j + 1]):
                j += 1
            else:
                break
        return j, DIFF
    end, count = _run(lines, i, _STAT.match)
    return (end, DIFF) if count else (i, "")


# --- Config --------------------------------------------------------------------------------

_JSON_LINE = re.compile(r"^\s*(?:\"[^\"]+\"\s*:\s*\S.*|\"[^\"]*\",|[{}\[\]]+,?)\s*$")
_YAML_LINE = re.compile(r"^\s*(?:- )*(?:[a-z_$][\w./$-]*:(?:\s+\S.*)?|- \S+|#.*)$")
_ENV_LINE = re.compile(r"^\s*(?:export )?[A-Z][A-Z0-9_]+(?:=.*|\x04)$")
_INI_SECTION = re.compile(r"^\s*\[\[?[\w.\" -]+\]\]?\s*$")
_INI_LINE = re.compile(r"^\s*(?:[\w.\"-]+\s*=\s*\S.*|[#;].*)$")
_DECODER = json.JSONDecoder(strict=False)


def _config(lines, i):
    if lines[i].lstrip()[:1] in ("{", "["):
        text = "\n".join(lines[i:]).lstrip()
        try:
            value, end = _DECODER.raw_decode(text)
        except (ValueError, RecursionError):
            value, end = None, 0
        rest = text[end:].split("\n", 1)[0].strip()
        if value and rest in ("", ",", ";") and (isinstance(value, dict) or '"' in text[:end] or len(value) > 3):
            return i + text[:end].count("\n") + 1, JSON
    if _JSON_LINE.match(lines[i]):
        end, count = _run(lines, i, _JSON_LINE.match)
        if count >= 3 and any(re.match(r'^\s*"[^"]+"\s*:', line) for line in lines[i:end]):
            return end, JSON
    if _INI_SECTION.match(lines[i]):
        end, count = _run(lines, i, lambda line: _INI_SECTION.match(line) or _INI_LINE.match(line))
        if count >= 2 and any(_INI_LINE.match(line) for line in lines[i:end]):
            return end, CONFIG
    end, count = _run(lines, i, _ENV_LINE.match)
    if count >= 2:
        return end, CONFIG
    # YAML: three or more key lines with nesting, so "status: done" notes stay prose.
    if _YAML_LINE.match(lines[i]) and not lines[i].lstrip().startswith(("- ", "#")):
        end = i
        while end < len(lines) and _YAML_LINE.match(lines[end]):
            end += 1
        block = lines[i:end]
        nested = any(a.rstrip().endswith(":") and re.match(r"^\s+\S", b) for a, b in zip(block, block[1:]))
        if len(block) >= 3 and nested:
            return end, YAML
    return i, ""


# --- Command output ------------------------------------------------------------------------

_ERROR_LINE = re.compile(r"^\s*(?:Uncaught |Unhandled |Caused by: |Exception in thread \S+ )*[\w.$]*(?:Error|Exception|Panic)\b(?: \[\w+\])?(?::.*)?$")
_FRAME = re.compile(
    r"^\s*(?:at .*\((?:.*:\d+(?::\d+)?|native|<anonymous>|Native Method|Unknown Source)\)"
    r"|at (?:async )?\S*[A-Za-z/]\S*:\d+:\d+|\.\.\. \d+ more|File \"[^\"]+\", line \d+.*)\s*$")

# One of these is enough.
_STRONG = re.compile("|".join((
    r"^\$ [a-z./~]\S*.*$",
    r"^(?:not )?ok \d+\b.*$", r"^TAP version \d+$",
    r"^[\u2139#] (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) [\d.]+$",
    r"^Ran \d+ tests? in [\d.]+s$", r"^(?=.*\.\.)[.sFExX]{8,}(?:\s*\[\s*\d+%\])?$",
    r"^=+ .*(?:passed|failed|error|skipped|no tests ran|test session starts|FAILURES|ERRORS|short test summary|warnings summary).* =+$",
    r"^(?:\d+ (?:passed|failed|skipped|errors?|warnings?|deselected|xfailed)(?:, )?)+ in [\d.]+ ?s(?: \([\d:]+\))?$",
    r"^\S+\.py(?:::\S+)? (?:[.sFEx]+|PASSED|FAILED|SKIPPED|ERROR)\s*\[\s*\d+%\]$",
    r"^(?:PASS|FAIL)\s+\S*[./]\S+.*$",
    r"^\s*(?:Test Suites|Tests|Snapshots):\s+.*\btotal$", r"^\s*(?:Test Files|Tests)\s{2,}\d+ .*\(\d+\)$",
    r"^test result: (?:ok|FAILED)\..*$", r"^test \S+ \.\.\. (?:ok|FAILED|ignored)$", r"^test\w* \(\S+\)(?: \.\.\.)? (?:ok|FAIL|ERROR|skipped.*)$",
    r"^--- (?:PASS|FAIL|SKIP): \S+ \([\d.]+s\)$", r"^(?:ok|FAIL)\s+\S+/\S+\s+(?:[\d.]+s|\(cached\)).*$",
    r"^\s*[\u2713\u2714\u2717\u2718\u2716\u00d7] .*\(?\b\d+(?:\.\d+)? ?m?s\)?$", r"^\u2713 \d+ modules transformed\.$", r"^\u2713 built in .*$",
    r"^\u2716 \d+ problems? \(.*\)$", r"^\s*\d+:\d+\s+(?:error|warning)\s{2,}.*$",
    r"^\S+(?:\(\d+,\d+\)|:\d+:\d+)(?::| -) (?:fatal )?(?:error|warning)\b.*$", r"^Found \d+ errors? in .*$",
    r"^npm (?:ERR!|WARN|error|warn|notice)\b.*$", r"^> [@\w./-]+@\d\S* \S+.*$",
    r"^(?:added|removed|changed|up to date,? audited) \d+ packages?\b.* in \S+$", r"^found \d+ vulnerabilities$",
    r"^\s+(?:Compiling|Checking|Downloaded|Finished|Running|Fresh) \S+.*(?:v\d|in [\d.]+s|target\(s\)|\(target).*$",
    r"^BUILD (?:SUCCESSFUL|FAILED)(?: in .*)?$", r"^make(?:\[\d+\])?: .*$", r"^(?:Requirement already satisfied|Successfully installed|Collecting) \S+.*[\d=<>].*$",
    r"^[dlbcps-](?:[r-][w-][xsStT-]){3}[@+. ].*$",
    r"^\[[\w./-]+(?: \(root-commit\))? [0-9a-f]{7,}\] .*$", r"^\s*\+?\s*[0-9a-f]{7,}\.{2,3}[0-9a-f]{7,}\s+\S+\s+-> \S+.*$",
    r"^\s*\* \[new (?:branch|tag)\].*$", r"^To (?:https?://|ssh://|git@)\S+$",
    r"^(?:Enumerating|Counting|Compressing|Writing|Receiving) objects: .*$", r"^remote: .*$", r"^(?:fatal|zsh|bash|sh): .*: .*$",
    r"^goroutine \d+ \[.*\]:$", r"^thread '.*' panicked at .*$", r"^(?:During handling of the above|The above) exception.*:$",
)))
# These need a second one next to them.
_WEAK = re.compile("|".join((
    r"^\[?\d{4}-\d\d-\d\d[T ]\d\d:\d\d.*$", r"^\[?\d\d:\d\d:\d\d(?:[.,]\d+)?\]? .*$",
    r"^\[?(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\]?[: ]\s*\S.*$",
    r"^\S+\.\w+\s+[\d.,]+ ?[kKM]i?B\b.*$",
    r"^On branch \S+$", r"^Your branch is .*$", r"^nothing to commit, .*$", r"^Already up to date\.$",
)))
_TAIL = re.compile(r"^(?:(?:OK|FAILED|PASSED|FAIL|PASS)(?: \(.*\))?|[-=]{20,}|total \d+|\s*\^[~^]*\s*|Exit code:? \d+)$")


def _trace(lines, i):
    n = len(lines)
    if lines[i].strip() == "Traceback (most recent call last):":
        j = i + 1
        while j < n and (lines[j][:1] in (" ", "\t") or not lines[j].strip()):
            j += 1
        if j < n and re.match(r"^[\w.]+(?::|$)", lines[j]):
            j += 1
        return j, OUTPUT
    start = i
    if _ERROR_LINE.match(lines[i]):
        # The message may wrap over a few lines before the first frame.
        while start < min(n - 1, i + 4) and lines[start].strip() and not _FRAME.match(lines[start]):
            start += 1
    if not _FRAME.match(lines[start]):
        return i, ""
    end, _ = _run(lines, start, lambda line: _FRAME.match(line) or line.startswith("Caused by: "))
    return end, OUTPUT


def _output(lines, i):
    end, mention = _trace(lines, i)
    if mention:
        return end, mention
    if not (_STRONG.match(lines[i]) or _WEAK.match(lines[i])):
        return i, ""
    end, strong, weak = i, 0, 0
    for j in range(i, len(lines)):
        line = lines[j].rstrip()
        if _STRONG.match(line):
            strong += 1
        elif _WEAK.match(line):
            weak += 1
        elif not line:
            continue
        elif not _TAIL.match(line):
            break
        end = j + 1
    return (end, OUTPUT) if strong or weak >= 2 else (i, "")


_DETECTORS = (_diff, _tree, _output, _config, _files)


def _find(lines, i):
    for detect in _DETECTORS:
        end, mention = detect(lines, i)
        if mention:
            return end, mention
    return i, ""


# --- Blocks --------------------------------------------------------------------------------

_LANG_MENTION = {
    "diff": DIFF, "patch": DIFF, "json": JSON, "jsonc": JSON, "json5": JSON, "jsonl": JSON, "yaml": YAML, "yml": YAML,
    "toml": CONFIG, "ini": CONFIG, "env": CONFIG, "dotenv": CONFIG, "conf": CONFIG, "properties": CONFIG,
    "log": OUTPUT, "logs": OUTPUT, "output": OUTPUT,
}
_PLAIN_LANGS = {"", "text", "txt", "plain", "plaintext", "console", "terminal", "shell-session", "shellsession", "tree"}
_SHELL_LANGS = {"sh", "bash", "zsh", "shell", "fish", "powershell"}


def _block_mention(block):
    """What a fenced block is, from its language and then from its lines."""
    head, _, body = block[3:].partition("\n")
    words = head.strip().lower().split()
    lang = words[0].strip("{}.`") if words else ""
    body = re.sub(r"(?:```|~~~)\s*\Z", "", body)
    if lang in _LANG_MENTION:
        return _LANG_MENTION[lang]
    if lang not in _PLAIN_LANGS and lang not in _SHELL_LANGS:
        return CODE
    lines = [line for line in body.split("\n") if line.strip()]
    found = {}  # mention kind -> lines it covers
    files = i = 0
    while i < len(lines):
        end, mention = _find(lines, i)
        if not mention:
            i += 1
            continue
        count = _FILES_MENTION.fullmatch(mention)
        if count:
            files += int(count.group(1))
            mention = "files"
        found[mention] = found.get(mention, 0) + end - i
        i = end
    if lang in _SHELL_LANGS:
        return OUTPUT if OUTPUT in found else CODE
    if found.get(OUTPUT):
        return OUTPUT
    if found:
        kind = max(found, key=found.get)
        if found[kind] * 2 > len(lines):
            return files_mention(files) if kind == "files" else kind
    return CODE if not lang else OUTPUT


def mention_blocks(text):
    """Replace technical blocks, fenced or not, by one short line each."""
    text = _FENCED.sub(lambda m: "\n" + _block_mention(m.group(0)) + "\n", text)
    lines = text.split("\n")
    out = []
    i = 0
    while i < len(lines):
        end, mention = _find(lines, i) if lines[i].strip() else (i, "")
        if mention:
            out.append(mention)
            i = end
        else:
            out.append(lines[i])
            i += 1
    return "\n".join(out)


def collapse(lines):
    """Neighbouring mentions become one: the first, with file counts added up."""
    out = []
    for line in lines:
        files = _FILES_MENTION.fullmatch(line)
        if files or line in (OUTPUT, DIFF, JSON, YAML, CONFIG, CODE):
            last = out[-1] if out else ""
            before = _FILES_MENTION.fullmatch(last)
            if before and files:
                out[-1] = files_mention(int(before.group(1)) + int(files.group(1)))
                continue
            if before or last in (OUTPUT, DIFF, JSON, YAML, CONFIG, CODE):
                continue
        out.append(line)
    return out


_COMMANDS = frozenset(
    "git npm npx pnpm yarn bun node deno python python3 pip pip3 uv cargo go rustc make cmake docker kubectl helm terraform"
    " brew apt apt-get sudo curl wget ssh scp rsync ls cd cp mv rm mkdir cat grep rg find sed awk jq tar unzip chmod chown"
    " export source echo env kill ps launchctl systemctl open gh orca claude codex opencode aws gcloud az psql sqlite3"
    " ffmpeg ffplay tsc eslint pytest bash sh zsh swift xcodebuild java mvn gradle ruby bundle rails php composer".split())


def inline_mention(code):
    """What a long inline `code` span is called in a sentence."""
    if code[:1] in "{[":
        try:
            if isinstance(_DECODER.decode(code), (dict, list)):
                return "some JSON"
        except (ValueError, RecursionError):
            pass
    words = re.sub(r"^\$ ", "", code).split()
    while words and re.fullmatch(r"[A-Z_][A-Z0-9_]*=\S*", words[0]):
        words.pop(0)
    if words and (words[0] in _COMMANDS or words[0].startswith("./") and len(words) > 1
                  or re.search(r"\s--?[A-Za-z][\w-]*", code) and re.fullmatch(r"[\w./-]+", words[0])):
        return "a command"
    return "code"
