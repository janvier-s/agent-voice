"""NeuTTS Mini 1 subprocess. Uses the same framed protocol as piper_synth.py and kokoro_synth.py.

Usage: neutts_synth.py <model_dir> <speaker> <language>, a JSON list of lines on stdin.
Writes a JSON header line ({"sample_rate": 24000, "timings": true}), then for each line a 4-byte
big-endian length and 16-bit mono PCM, and a 4-byte length and JSON: the start in seconds of each
`line.split()` word, or null when the engine gives no usable word timings.
"""
import ctypes
import hashlib
import json
import os
import pathlib
import platform
import re
import secrets
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time

# Always disable telemetry and keep runtime offline once weights are cached locally.
os.environ["NEUTTS_TELEMETRY"] = "0"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
os.environ["HF_HUB_OFFLINE"] = "1"

import numpy as np
from neutts import NeuTTSMini

import timing

# NeuTTS Mini 1 caps output at 30 seconds per call; split unusually long sentences on clauses.
MAX_CHARS = 220
MAX_CJK_CHARS = 90
_CJK_LANGS = {"zh", "ja", "ko"}
_CLAUSE_SPLIT = re.compile(r"(?<=[,;:\u3001\uff0c\uff1b\uff1a\u2014\u2013])\s*")


def _split_long(text, lang):
    """Break a sentence that could exceed NeuTTS's 30 s per-call cap into natural chunks."""
    limit = MAX_CJK_CHARS if lang in _CJK_LANGS else MAX_CHARS
    text = text.strip()
    if len(text) <= limit:
        return [text] if text else []
    chunks = []
    remaining = text
    while len(remaining) > limit:
        window = remaining[:limit]
        cut = -1
        for match in _CLAUSE_SPLIT.finditer(window):
            if match.end() >= limit // 3:
                cut = match.end()
        if cut <= 0:
            space = window.rfind(" ")
            cut = space + 1 if space >= limit // 3 else limit
        piece = remaining[:cut].strip()
        if piece:
            chunks.append(piece)
        remaining = remaining[cut:].strip()
    if remaining:
        chunks.append(remaining)
    return chunks


def _norm(word):
    return re.sub(r"[\W_]+", "", str(word).lower())


def _word_starts(line, words):
    """Map NeuTTS Word(text, start, end) entries onto `line.split()` transcript words.

    Handles acronyms split into letters (`NeuTTS` -> `Neu`, `T`, `T`, `S`), expanded numbers
    (`42` -> `forty`, `two`), and falls back cleanly for non-Latin scripts (pinyin / kana).
    """
    surface = line.split()
    if not surface or not words:
        return None
    chars = []
    owners = []
    word_starts = set()
    for wi, word in enumerate(surface):
        norm = _norm(word)
        if norm:
            word_starts.add(len(chars))
        for ch in norm:
            chars.append(ch)
            owners.append(wi)
    text = "".join(chars)
    starts = [None] * len(surface)
    matched_token = [None] * len(surface)
    pos = 0
    for ti, item in enumerate(words):
        norm = _norm(item.text)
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
        wi = owners[at]
        if starts[wi] is None:
            starts[wi] = float(item.start)
            matched_token[wi] = ti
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
        prev_tok = matched_token[idx - 1] if idx > 0 else -1
        next_tok = matched_token[gap_end] if gap_end < len(surface) else len(words)
        if prev_tok is not None and next_tok is not None and prev_tok + 1 < next_tok:
            gap_starts = [float(words[t].start) for t in range(prev_tok + 1, next_tok)]
            spread = timing.spread([1] * (gap_end - idx), gap_starts)
            if spread:
                for offset, val in enumerate(spread):
                    starts[idx + offset] = val
        idx = gap_end

    filled = timing.fill(starts)
    return timing.relative(filled, 0.0) if filled is not None else None


def _neural_engine_mode(model_dir):
    """Use Apple Neural Engine in the background on M2+ macOS 14+ when Core ML bundles exist."""
    if platform.system() != "Darwin" or not any(model_dir.glob("*.mlmodelc")):
        return "off"
    try:
        major = int((platform.mac_ver()[0] or "0").split(".", 1)[0])
        if major < 14:
            return "off"
        proc = subprocess.run(["/usr/sbin/sysctl", "-n", "hw.optional.arm.FEAT_I8MM"],
                              capture_output=True, text=True, timeout=5)
        return "background" if proc.stdout.strip() == "1" else "off"
    except (ValueError, OSError, subprocess.SubprocessError):
        return "off"


def _thread_count():
    """Optimal CPU thread count for the 37M NeuTTS Mini 1 model.

    Using 4+ threads on small ggml models triggers cross-core barrier stalls (especially when
    other apps or agents are active); 2 threads hits the latency/throughput sweet spot.
    """
    override = os.environ.get("AGENTVOICE_NEUTTS_THREADS", "").strip()
    if override.isdigit() and int(override) > 0:
        return int(override)
    return min(2, max(1, os.cpu_count() or 2))


def _synthesize_line(tts, line, speaker, lang):
    """Synthesize one sentence (splitting if needed), returning (float32 samples, word starts)."""
    pieces = _split_long(line, lang)
    if not pieces:
        return np.zeros(tts.sample_rate // 10, dtype=np.float32), None
    audio_parts = []
    all_words = []
    offset = 0.0
    for piece in pieces:
        samples, words = tts.infer_with_words(piece, speaker=speaker, language=lang)
        samples = np.asarray(samples, dtype=np.float32)
        audio_parts.append(samples)
        for item in words or ():
            all_words.append(type("Word", (), {
                "text": item.text,
                "start": float(item.start) + offset,
                "end": float(item.end) + offset,
            })())
        offset += len(samples) / float(tts.sample_rate)
    audio = np.concatenate(audio_parts) if len(audio_parts) > 1 else audio_parts[0]
    if not len(audio):
        audio = np.zeros(tts.sample_rate // 10, dtype=np.float32)
    return audio, _word_starts(line, all_words)


def _write_framed(out, tts, lines, speaker, lang):
    """Write framed 24 kHz PCM + word timings for `lines` to binary stream `out`."""
    out.write(json.dumps({"sample_rate": int(tts.sample_rate), "timings": True}).encode("ascii") + b"\n")
    out.flush()
    for line in lines:
        samples, starts = _synthesize_line(tts, line, speaker, lang)
        pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2").tobytes()
        words = json.dumps(starts).encode("ascii")
        out.write(struct.pack(">I", len(pcm)) + pcm)
        out.write(struct.pack(">I", len(words)) + words)
        out.flush()


def _script_mtime():
    try:
        return pathlib.Path(__file__).stat().st_mtime_ns
    except OSError:
        return 0


def _open_server_socket(model_dir):
    """Bind a local-only socket: Unix socket on POSIX (short path), loopback TCP on Windows."""
    if hasattr(socket, "AF_UNIX") and os.name != "nt":
        tag = hashlib.sha1(str(model_dir).encode("utf-8")).hexdigest()[:12]
        sock_path = pathlib.Path(tempfile.gettempdir()) / f"av-neutts-{os.getuid()}-{tag}.sock"
        try:
            sock_path.unlink(missing_ok=True)
        except OSError:
            pass
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(str(sock_path))
        try:
            os.chmod(sock_path, 0o600)
        except OSError:
            pass
        srv.listen(8)
        return srv, "unix", str(sock_path)
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    srv.listen(8)
    port = srv.getsockname()[1]
    return srv, "tcp", port


def _prefer_performance_cores():
    """Keep detached NeuTTS helpers on Apple Silicon P-cores instead of E-cores under load."""
    if platform.system() != "Darwin":
        return
    try:
        lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
        # QOS_CLASS_USER_INITIATED (0x19): responsive audio without requiring root privileges.
        lib.pthread_set_qos_class_self_np(ctypes.c_uint(0x19), ctypes.c_int(0))
    except OSError:
        pass


def _serve(model_dir, info_path, idle_seconds):
    """Keep NeuTTSMini warm in memory and serve synthesis requests over a local socket."""
    _prefer_performance_cores()
    root = pathlib.Path(model_dir).resolve()
    info_file = pathlib.Path(info_path).resolve()
    started_mtime = _script_mtime()
    token = secrets.token_hex(16)
    stop = [False]

    def _handle_signal(*_):
        stop[0] = True

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    tts = NeuTTSMini(
        backbone_repo=str(root),
        neural_engine=_neural_engine_mode(root),
        n_threads=_thread_count(),
    )
    srv, kind, addr = _open_server_socket(root)
    srv.settimeout(5.0)

    info = {
        "pid": os.getpid(),
        "kind": kind,
        "addr": addr,
        "token": token,
        "model_dir": str(root),
        "script_mtime": started_mtime,
        "version": 1,
    }
    tmp_info = info_file.with_name(f".{info_file.name}.{os.getpid()}.tmp")
    info_file.parent.mkdir(parents=True, exist_ok=True)
    tmp_info.write_text(json.dumps(info), encoding="utf-8")
    try:
        os.chmod(tmp_info, 0o600)
    except OSError:
        pass
    os.replace(tmp_info, info_file)

    last_active = time.monotonic()
    try:
        while not stop[0]:
            if time.monotonic() - last_active >= idle_seconds:
                break
            if started_mtime and _script_mtime() != started_mtime:
                break
            if not info_file.is_file():
                break
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            last_active = time.monotonic()
            with conn:
                conn.settimeout(10.0)
                reader = conn.makefile("rb")
                writer = conn.makefile("wb")
                try:
                    raw = reader.readline(1024 * 1024)
                    if not raw:
                        continue
                    req = json.loads(raw.decode("utf-8"))
                    if not isinstance(req, dict) or req.get("token") != token:
                        continue
                    cmd = req.get("cmd")
                    if cmd == "shutdown":
                        writer.write(b'{"ok":true}\n')
                        writer.flush()
                        stop[0] = True
                        break
                    if cmd == "ping":
                        writer.write(b'{"ok":true}\n')
                        writer.flush()
                        continue
                    if cmd == "synth":
                        conn.settimeout(None)
                        lines = req.get("lines") or []
                        speaker = str(req.get("speaker") or "amelia")
                        lang = str(req.get("lang") or "en")
                        _write_framed(writer, tts, lines, speaker, lang)
                except (BrokenPipeError, ConnectionResetError, TimeoutError, socket.timeout, OSError, ValueError):
                    pass
                finally:
                    try:
                        writer.close()
                    except OSError:
                        pass
                    try:
                        reader.close()
                    except OSError:
                        pass
            last_active = time.monotonic()
    finally:
        try:
            srv.close()
        except OSError:
            pass
        if kind == "unix":
            try:
                pathlib.Path(addr).unlink(missing_ok=True)
            except OSError:
                pass
        try:
            current = json.loads(info_file.read_text(encoding="utf-8"))
            if current.get("pid") == os.getpid():
                info_file.unlink(missing_ok=True)
        except (OSError, ValueError):
            pass
        tts.close()


def main():
    if len(sys.argv) >= 4 and sys.argv[1] == "--serve":
        idle = 600.0
        if len(sys.argv) >= 6 and sys.argv[4] == "--idle":
            idle = max(10.0, float(sys.argv[5]))
        _serve(sys.argv[2], sys.argv[3], idle)
        return
    model_dir, speaker, lang = sys.argv[1:4]
    _prefer_performance_cores()
    root = pathlib.Path(model_dir).resolve()
    # Keep stdout clean for the binary framed protocol even if neutts logs to stdout.
    out = os.fdopen(os.dup(sys.stdout.fileno()), "wb")
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    tts = NeuTTSMini(
        backbone_repo=str(root),
        language=lang,
        neural_engine=_neural_engine_mode(root),
        n_threads=_thread_count(),
    )
    try:
        lines = json.load(sys.stdin)
        _write_framed(out, tts, lines, speaker, lang)
    finally:
        tts.close()
        out.close()


if __name__ == "__main__":
    main()
