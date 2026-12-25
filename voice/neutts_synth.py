"""NeuTTS Mini 1 subprocess. Uses the same framed protocol as piper_synth.py and kokoro_synth.py.

Usage: neutts_synth.py <model_dir> <speaker> <language>, a JSON list of lines on stdin.
Writes a JSON header line ({"sample_rate": 24000, "timings": true}), then for each line a 4-byte
big-endian length and 16-bit mono PCM, and a 4-byte length and JSON: the start in seconds of each
`line.split()` word, or null when the engine gives no usable word timings.

neutts_synth.py --serve <model_dir> <info_file> [--idle SECONDS] keeps the model loaded and answers
the same frames over a local socket ("Keep NeuTTS warm"). See `_serve`.
"""
import collections
import ctypes
import hmac
import json
import os
import pathlib
import platform
import re
import secrets
import signal
import socket
import struct
import sys
import tempfile
import threading
import time

# Always disable telemetry and keep runtime offline: the weights are local files.
os.environ["NEUTTS_TELEMETRY"] = "0"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
os.environ["HF_HUB_OFFLINE"] = "1"

import numpy as np
from neutts import NeuTTSMini

import timing

# NeuTTS Mini 1 speaks at most 30 seconds per call; split unusually long sentences on clauses.
MAX_CHARS = 220
MAX_CJK_CHARS = 90
MIN_CHARS = 20  # a piece this short that is still refused is a real error
_CJK_LANGS = {"zh", "ja", "ko"}
# ASCII punctuation ends a clause only before a space: "1,000" and "10:30" stay whole.
_CLAUSE_SPLIT = re.compile(r"(?<=[,;:])\s+|(?<=[\u3001\uff0c\uff1b\uff1a\u2014\u2013])\s*")
Word = collections.namedtuple("Word", "text start")


def _split_long(text, limit):
    """Break `text` into natural chunks of at most `limit` characters."""
    chunks = []
    remaining = text.strip()
    while len(remaining) > limit:
        window = remaining[:limit]
        cut = -1
        for match in _CLAUSE_SPLIT.finditer(window):
            if match.end() >= limit // 3:
                cut = match.end()
        if cut <= 0:
            space = window.rfind(" ")
            cut = space + 1 if space >= limit // 3 else limit
        chunks.append(remaining[:cut].strip())
        remaining = remaining[cut:].strip()
    return [chunk for chunk in (*chunks, remaining) if chunk]


def _word_starts(line, words):
    """Map NeuTTS Word(text, start, end) entries onto `line.split()` transcript words.

    Handles acronyms split into letters (`NeuTTS` -> `Neu`, `T`, `T`, `S`), expanded numbers
    (`42` -> `forty`, `two`), and falls back cleanly for non-Latin scripts (pinyin / kana).
    """
    surface = line.split()
    if not surface or not words:
        return None
    spoken = [timing.normalized(item.text) for item in words]
    chars = []
    owners = []
    word_starts = set()
    for wi, word in enumerate(surface):
        norm = timing.normalized(word)
        if norm:
            word_starts.add(len(chars))
        for ch in norm:
            chars.append(ch)
            owners.append(wi)
    text = "".join(chars)
    starts = [None] * len(surface)
    first_token = [None] * len(surface)  # the engine words each transcript word begins and ends with
    last_token = [None] * len(surface)
    pos = 0
    for ti, item in enumerate(words):
        norm = spoken[ti]
        if not norm:
            continue
        # Prefer immediate continuation inside the current word (e.g. "T", "T", "S" in "NeuTTS")
        # before searching ahead for a later word start.
        if text.startswith(norm, pos):
            at = pos
        else:
            limit = 24 if len(norm) == 1 else 160
            end = min(len(text), pos + limit + len(norm))
            found = [pos + m.start() for m in re.finditer(re.escape(norm), text[pos:end])]
            if not found:
                continue
            at = next((s for s in found if s in word_starts), None if len(norm) == 1 else found[0])
            if at is None:
                continue
            # A long jump needs the next engine word to agree, so the "two" spoken for "2 cats and
            # two dogs" does not land on the later "two".
            following = next((n for n in spoken[ti + 1:] if n), "")
            if owners[at] - owners[pos] > 2 and not text.startswith(following, at + len(norm)):
                continue
        wi = owners[at]
        if starts[wi] is None:
            starts[wi] = float(item.start)
            first_token[wi] = ti
        last_token[wi] = ti
        pos = at + len(norm)

    matched = sum(1 for s in starts if s is not None)
    if not matched or matched * 2 < len(surface):
        return timing.spread([1] * len(surface), [float(item.start) for item in words])

    # Fill gaps (like "42" spoken as "forty two") from the unmatched engine words between anchors.
    idx = 0
    while idx < len(surface):
        if starts[idx] is not None:
            idx += 1
            continue
        gap_end = idx
        while gap_end < len(surface) and starts[gap_end] is None:
            gap_end += 1
        prev_tok = last_token[idx - 1] if idx > 0 else -1
        next_tok = first_token[gap_end] if gap_end < len(surface) else len(words)
        if prev_tok + 1 < next_tok:
            gap_starts = [float(words[t].start) for t in range(prev_tok + 1, next_tok)]
            spread = timing.spread([1] * (gap_end - idx), gap_starts)
            if spread:
                for offset, val in enumerate(spread):
                    starts[idx + offset] = val
        idx = gap_end

    filled = timing.fill(starts)
    return timing.relative(filled, 0.0) if filled is not None else None


def _load(model_dir, language="en"):
    """Open the model. Its Core ML files are only downloaded on Macs that can use them (M2 or newer,
    macOS 14 or newer: see local_voices.neutts_wants_coreml), so finding them is reason to use them."""
    return NeuTTSMini(
        backbone_repo=str(model_dir),
        language=language,
        neural_engine="background" if any(model_dir.glob("*.mlmodelc")) else "off",
        n_threads=_thread_count(),
        telemetry=False,
    )


def _thread_count():
    """Optimal CPU thread count for the 37M NeuTTS Mini 1 model.

    Using 4+ threads on small ggml models triggers cross-core barrier stalls (especially when
    other apps or agents are active); 2 threads hits the latency/throughput sweet spot.
    """
    return min(2, os.cpu_count() or 2)


def _infer(tts, text, speaker, lang, limit):
    """Yield (samples, words) for `text` in pieces the engine accepts. Its cap is on seconds, not
    characters: digits and acronyms take far longer to say than prose, so a refused piece is split
    again. A piece with nothing to say (an emoji, "***") yields nothing."""
    for piece in _split_long(text, limit):
        try:
            result = tts.infer_with_words(piece, speaker=speaker, language=lang)
        except ValueError:
            if not any(ch.isalnum() for ch in piece):
                continue
            if len(piece) <= MIN_CHARS:
                raise
            yield from _infer(tts, piece, speaker, lang, max(MIN_CHARS, len(piece) // 2))
        else:
            yield result


def _synthesize_line(tts, line, speaker, lang):
    """Synthesize one sentence (splitting if needed), returning (float32 samples, word starts)."""
    parts = []
    words = []
    offset = 0.0
    for samples, spoken in _infer(tts, line, speaker, lang, MAX_CJK_CHARS if lang in _CJK_LANGS else MAX_CHARS):
        samples = np.asarray(samples, dtype=np.float32)
        parts.append(samples)
        words.extend(Word(item.text, float(item.start) + offset) for item in spoken or ())
        offset += len(samples) / float(tts.sample_rate)
    if not offset:  # the player needs audio for every sentence: a tenth of a second of silence
        return np.zeros(tts.sample_rate // 10, dtype=np.float32), None
    return np.concatenate(parts), _word_starts(line, words)


_VOICE_LOCK = threading.Lock()


def _ensure_extra_voice(tts, model_dir, speaker):
    """Register a pre-encoded `.mtv` voice from `<model_dir>/voices/` on first use."""
    if speaker in getattr(tts, "SPEAKERS", ()) or speaker in getattr(tts, "_added", ()):
        return
    voices_dir = pathlib.Path(model_dir) / "voices"
    mtv = voices_dir / f"{speaker}.mtv"
    meta_path = voices_dir / "voices.json"
    if not mtv.is_file() or not meta_path.is_file():
        return
    with _VOICE_LOCK:
        if speaker in getattr(tts, "_added", ()):
            return
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        info = meta.get(speaker) if isinstance(meta, dict) else None
        if not isinstance(info, dict) or not info.get("transcript"):
            return
        tts.add_voice(speaker, str(mtv), str(info["transcript"]), language=str(info.get("language") or "en"))


def _write_framed(out, tts, lines, speaker, lang, model_dir=None):
    """Write framed 24 kHz PCM + word timings for `lines` to binary stream `out`."""
    if model_dir is not None:
        _ensure_extra_voice(tts, model_dir, speaker)
    out.write(json.dumps({"sample_rate": int(tts.sample_rate), "timings": True}).encode("ascii") + b"\n")
    out.flush()
    for line in lines:
        samples, starts = _synthesize_line(tts, line, speaker, lang)
        pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2").tobytes()
        words = json.dumps(starts).encode("ascii")
        out.write(struct.pack(">I", len(pcm)) + pcm)
        out.write(struct.pack(">I", len(words)) + words)
        out.flush()


def _code_stamp():
    """Changes when a plugin update replaces the code a running helper has loaded."""
    try:
        return [os.stat(path).st_mtime_ns for path in (__file__, timing.__file__)]
    except OSError:
        return None


def _open_server_socket():
    """Bind a local-only socket: Unix socket on POSIX, loopback TCP on Windows. The Unix path is
    new each time, so a helper that is finishing never removes the socket of its successor."""
    if hasattr(socket, "AF_UNIX") and os.name != "nt":
        name = f"av-neutts-{secrets.token_hex(6)}.sock"
        path = os.path.join(tempfile.gettempdir(), name)
        if len(os.fsencode(path)) > 100:  # the system limit is 104 to 108 bytes
            path = os.path.join("/tmp", name)
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(path)
        os.chmod(path, 0o600)  # before listen: nobody can have connected yet
        srv.listen(8)
        return srv, "unix", path
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    srv.listen(8)
    return srv, "tcp", srv.getsockname()[1]


def _prefer_performance_cores():
    """Keep detached NeuTTS helpers on Apple Silicon P-cores instead of E-cores under load."""
    if platform.system() != "Darwin":
        return
    try:
        lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
        # QOS_CLASS_USER_INITIATED (0x19): responsive audio without requiring root privileges.
        lib.pthread_set_qos_class_self_np(ctypes.c_uint(0x19), ctypes.c_int(0))
    except (OSError, AttributeError):
        pass


def _publish(info_file, info):
    """Write the private file clients find the helper by (it holds the token), in one step."""
    info_file.parent.mkdir(parents=True, exist_ok=True)
    tmp = info_file.with_name(f".{info_file.name}.{os.getpid()}.tmp")
    with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as out:
        json.dump(info, out)
    os.replace(tmp, info_file)


def _owns(info_file, token):
    """True while the info file names this helper. Deleting or replacing the file retires it."""
    try:
        return json.loads(info_file.read_text(encoding="utf-8"))["token"] == token
    except (OSError, ValueError, KeyError, TypeError):
        return False


def _answer(conn, tts, token, model_dir=None):
    """Serve one connection. Returns False when it asked the helper to stop."""
    conn.settimeout(10.0)
    with conn.makefile("rb") as reader, conn.makefile("wb") as writer:
        raw = reader.readline(1024 * 1024)
        req = json.loads(raw) if raw else None  # warming up only connects
        if not isinstance(req, dict) or not hmac.compare_digest(str(req.get("token")).encode(), token.encode()):
            return True
        if req.get("cmd") == "shutdown":
            writer.write(b'{"ok":true}\n')
            return False
        if req.get("cmd") == "synth":
            conn.settimeout(60.0)  # a client that stops reading must not hold the helper forever
            _write_framed(writer, tts, req["lines"], req["speaker"], req["lang"], model_dir=model_dir)
    return True


def _serve(model_dir, info_path, idle_seconds):
    """Keep the model in memory and answer requests over a local socket.

    Each connection has its own thread and the engine takes turns between their sentences, so a
    short request (a workspace intro) does not wait for the end of a long reply. The helper ends by
    itself: after `idle_seconds` without a request, when an update replaces its code, on a shutdown
    request, or once `info_path` no longer names it (turned off, replaced by another helper, or the
    plugin's folder was removed). Requests already running are finished first."""
    info_file = pathlib.Path(info_path).resolve()
    stamp = _code_stamp()
    token = secrets.token_hex(16)
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())

    tts = _load(model_dir)
    srv, kind, addr = _open_server_socket()
    running = []

    def session(conn):
        _prefer_performance_cores()
        try:
            with conn:
                if not _answer(conn, tts, token, model_dir=model_dir):
                    stop.set()
        except Exception:
            pass  # the client left, or the engine refused the text: the client sees the stream end

    try:
        srv.settimeout(min(2.0, idle_seconds))
        _publish(info_file, {"kind": kind, "addr": addr, "token": token, "model_dir": str(model_dir), "code": stamp})
        last_active = time.monotonic()
        while (not stop.is_set() and time.monotonic() - last_active < idle_seconds
               and _code_stamp() == stamp and _owns(info_file, token)):
            running = [thread for thread in running if thread.is_alive()]
            if running:
                last_active = time.monotonic()
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            last_active = time.monotonic()
            running.append(threading.Thread(target=session, args=(conn,), daemon=True))
            running[-1].start()
    finally:
        srv.close()
        if kind == "unix":
            pathlib.Path(addr).unlink(missing_ok=True)
        if _owns(info_file, token):
            info_file.unlink(missing_ok=True)
        for thread in running:
            thread.join()
        tts.close()


def main():
    if sys.argv[1:2] == ["--serve"]:
        idle = float(sys.argv[5]) if sys.argv[4:5] == ["--idle"] else 600.0
        _serve(pathlib.Path(sys.argv[2]).resolve(), sys.argv[3], idle)
        return
    model_dir, speaker, lang = sys.argv[1:4]
    _prefer_performance_cores()
    # Keep stdout clean for the binary framed protocol: neutts prints to stdout.
    out = os.fdopen(os.dup(sys.stdout.fileno()), "wb")
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    root = pathlib.Path(model_dir).resolve()
    tts = _load(root, lang)
    try:
        _write_framed(out, tts, json.load(sys.stdin), speaker, lang, model_dir=root)
    finally:
        tts.close()
        out.close()


if __name__ == "__main__":
    main()
