"""Speech sources for the player. Each produces complete sentences of 16-bit mono PCM, in
order, so playback can never stop in the middle of a word.

- Piper (voice ids "piper:<name>"): local neural voices, much faster than real time and
  offline. The runtime and each voice are installed on first use into piper/ next to these
  scripts; Piper runs under its own Python because onnxruntime lags new Python releases.
- Edge TTS (Microsoft voices): online, and throttled or blocked when used a lot. Finished
  audio is cached so a re-read needs no request, and a reply Edge cannot start falls back to
  a Piper voice for the same language.
"""
import asyncio
import hashlib
import importlib.util
import json
import os
import pathlib
import queue
import re
import shutil
import struct
import subprocess
import threading
import time
import urllib.parse
import urllib.request

import store
import local_voices
import timing
import workspace_voices

PIPER_PREFIX = "piper:"
PIPER_VOICES_REVISION = "6f75de497640247e030d7607ac2a5fe335b6f8e9"
PIPER_VOICES_INDEX_SHA256 = "6e67342ffef49ae65fcbc450c953e66cebfeb5ec056bca53fac8cb9c89eb908b"
PIPER_VOICES_URL = f"https://huggingface.co/rhasspy/piper-voices/resolve/{PIPER_VOICES_REVISION}"
PIPER_ID = re.compile(r"[a-z]{2,3}_[A-Z]{2}-[A-Za-z0-9_]+-(?:x_low|low|medium|high)\Z")
IDLE_TIMEOUT = 20  # seconds without anything from Edge before giving up
EDGE_SAMPLE_RATE = 24_000
CACHE_ENTRIES = 40
PYTHON_VERSIONS = ("3.13", "3.12", "3.11", "3.14")  # onnx 1.24 needs 3.11 or newer

# Local voice used when Edge fails before sending audio, by language.
PIPER_FALLBACK = {
    "en": "en_US-hfc_male-medium",
    "fr": "fr_FR-siwis-medium",
    "de": "de_DE-thorsten-medium",
    "es": "es_ES-davefx-medium",
    "it": "it_IT-paola-medium",
    "pt": "pt_BR-faber-medium",
    "nl": "nl_NL-pim-medium",
    "pl": "pl_PL-gosia-medium",
    "ru": "ru_RU-irina-medium",
    "zh": "zh_CN-huayan-medium",
    "ko": "ko_KR-kss-medium",
    "ar": "ar_JO-kareem-medium",
    "hi": "hi_IN-pratham-medium",
    "tr": "tr_TR-dfki-medium",
    "sv": "sv_SE-nst-medium",
}


def is_piper(voice):
    return str(voice).startswith(PIPER_PREFIX)


_disabled_cache = (None, frozenset())


def disabled_voices():
    """Voices turned off in the Settings voice library, re-read only when the state file changes."""
    global _disabled_cache
    try:
        stat = store.STATE.stat()
        key = (str(store.STATE), stat.st_mtime_ns, stat.st_size)
    except OSError:
        key = None
    if key is None or key != _disabled_cache[0]:
        listed = store.load_state().get("disabled_voices", [])
        voices = frozenset(v for v in listed if isinstance(v, str)) if isinstance(listed, list) else frozenset()
        _disabled_cache = (key, voices)
    return _disabled_cache[1]


def is_disabled(voice):
    return voice in disabled_voices()


def fallback_voice(voice):
    """The Piper voice to use when Edge `voice` fails. Multilingual voices fall back to English."""
    lang = str(voice).split("-")[0].lower()
    if "Multilingual" in str(voice):
        lang = "en"
    return PIPER_PREFIX + PIPER_FALLBACK.get(lang, PIPER_FALLBACK["en"])


def rate_multiplier(rate):
    """Convert an Edge TTS rate such as -5% or +32% into a speed multiplier."""
    try:
        value = str(rate or "").strip()
        if value.endswith("%"):
            return max(0.1, 1.0 + float(value[:-1]) / 100.0)
    except Exception:
        pass
    return 1.0


def _quiet():
    """Keep helper processes from flashing a console window on Windows."""
    return {"creationflags": 0x08000000} if os.name == "nt" else {}


def find_ffmpeg(ffplay=""):
    found = shutil.which("ffmpeg")
    if found:
        return found
    if ffplay:
        sibling = pathlib.Path(ffplay).with_name("ffmpeg.exe" if ffplay.lower().endswith(".exe") else "ffmpeg")
        if sibling.is_file():
            return str(sibling)
    return ""


class Speech:
    """Sentences produced in the background; `get` returns them in order, then None.

    `timings[i]` holds the start, in seconds into sentence i's audio, of each word of
    `lines[i].split()`, as the engine reported it; None when the engine gives no real timing
    (Kokoro, system voices, Piper without alignments)."""

    def __init__(self):
        self._queue = queue.Queue()
        self.sample_rate = None
        self.engine = ""
        self.lines = []
        self.timings = []
        self.count = 0
        self.seconds = 0.0
        self.first_after = None
        self.finished = False
        self.expected = 1  # estimated sentence count until `finished`
        self._started = time.monotonic()

    def elapsed(self):
        return time.monotonic() - self._started

    def put(self, pcm, words=None):
        if not pcm:
            return
        if self.first_after is None:
            self.first_after = time.monotonic() - self._started
        self.timings.append(words)
        self.count += 1
        self.seconds += len(pcm) / 2 / self.sample_rate
        self._queue.put(pcm)

    def finish(self):
        self.finished = True
        self._queue.put(None)

    def get(self, timeout):
        """Next sentence, None once finished; raises queue.Empty if none is ready in time."""
        return self._queue.get(timeout=timeout)


_SENTENCE_END = re.compile(r"[.!?。！？]+(?:[\"'”’)\]]*)(?:\s+|$)")


def estimate_sentences(text):
    """Rough sentence count, for progress before synthesis has finished."""
    return max(1, len([piece for piece in _SENTENCE_END.split(str(text or "")) if piece.strip()]))


def sentences(text):
    """Split once for both the transcript and local engines, keeping punctuation."""
    result = []
    start = 0
    for end in re.finditer(r"""(?:[.!?]+["'”’)]*(?=\s|$)|[。！？]+[”’」]*|\n+)""", text):
        line = text[start:end.end()].strip()
        if re.search(r"(?i)\b(?:mr|mrs|ms|dr|prof|sr|jr|vs|etc|approx|e\.g|i\.e|[A-Z])\.$", line):
            continue
        # A sentence never goes on in lowercase: "in 52. and make", "v1.2. then" stay one line.
        if not end.group(0).startswith("\n") and re.match(r"\s*[a-z]", text[end.end():]):
            continue
        if line:
            result.append(line)
        start = end.end()
    if text[start:].strip():
        result.append(text[start:].strip())
    return result


def installed(voice):
    """True when the runtime and files of `voice` are on this computer (Edge needs only its package)."""
    voice = str(voice or "")
    if voice.startswith("kokoro:"):
        return voice[7:] in local_voices.VOICES and local_voices.kokoro_installed()
    if voice.startswith("neutts:"):
        return voice[7:] in local_voices.NEUTTS_MAP and local_voices.neutts_installed(voice)
    if voice.startswith("system:"):
        try:
            return voice[7:] in {key for key, _, _ in local_voices.system_voices()}
        except Exception:
            return False
    if is_piper(voice):
        return piper_python().is_file() and _voice_ready(voice[len(PIPER_PREFIX):])
    return bool(voice) and importlib.util.find_spec("edge_tts") is not None


def available(voice):
    """True when `voice` can read now, without installing or downloading anything."""
    return not is_disabled(voice) and installed(voice)


def needs_setup(voice):
    """True when reading with `voice` would start an install or download the user has not asked for.
    Only picking a voice, a test or a read the user starts may do that, never an automatic reply.
    While a setup is already running, a reply waits for it instead."""
    if not str(voice).startswith((PIPER_PREFIX, "kokoro:", "neutts:")) or installed(voice):
        return False
    return store.read_status("setup").get("phase") not in ("installing", "downloading")


def _must_ask(voice, clip):
    return getattr(clip, "source", "") in store.AUTOMATIC and needs_setup(voice)


def prepare(voice):
    """Install the runtime of a local voice and download it, if missing. Progress shows as setup."""
    if voice.startswith("kokoro:"):
        local_voices.ensure_kokoro(voice)
    elif voice.startswith("neutts:"):
        local_voices.ensure_neutts(voice)
    elif is_piper(voice):
        ensure_piper(voice[len(PIPER_PREFIX):])


def start(text, voice, rate, clip, ffmpeg, fallback=""):
    """Begin producing `text` as sentences in the background. When `voice` (a workspace's own)
    fails before any audio, `fallback` (the main voice) reads it instead."""
    # No disabled check here: a disabled workspace voice is never chosen (voice_for, available),
    # and the main voice always reads. The worker re-enables a voice chosen as main, so a disabled
    # main voice is stale state, and silence would be worse than reading with it.
    speech = Speech()
    speech.expected = estimate_sentences(text)
    threading.Thread(target=_produce, args=(speech, text, voice, rate, clip, ffmpeg, fallback), daemon=True).start()
    return speech


def _produce(speech, text, voice, rate, clip, ffmpeg, fallback=""):
    started = time.monotonic()
    outcome = "done"
    try:
        if voice.startswith("kokoro:"):
            speech.engine = voice
            cmd = local_voices.ensure_kokoro(voice)
            done = _framed(speech, text, cmd + [str(rate_multiplier(rate))], clip)
        elif voice.startswith("neutts:"):
            done = _neutts(speech, text, voice, clip)
        elif voice.startswith("system:"):
            speech.engine = voice
            name = voice[7:]
            if not ffmpeg or name not in {key for key, _, _ in local_voices.system_voices()}:
                raise RuntimeError("Install ffmpeg and select an available system voice")
            speech.sample_rate = 24000
            speech.lines = sentences(text)
            speech.expected = len(speech.lines)
            done = True
            for line in speech.lines:
                if not clip.live():
                    done = False
                    break
                pcm = local_voices.system_audio(name, line, ffmpeg)
                if not pcm:
                    raise RuntimeError("Empty system audio")
                speech.put(pcm)
            if done:
                store.write_status("setup", {"phase": "ready", "voice": voice})
        elif is_piper(voice):
            done = _piper(speech, text, voice, rate, clip)
        else:
            try:
                done = _edge(speech, text, voice, rate, clip, ffmpeg)
            except Exception as exc:
                if speech.count or fallback or not clip.live():
                    raise
                local = fallback_voice(voice)
                if is_disabled(local):
                    raise RuntimeError(f"Edge TTS is unreachable and the offline voice {local} is turned off "
                                       "in Settings > Voice library. Turn it back on to read offline.") from exc
                if _must_ask(local, clip):
                    raise RuntimeError(f"Edge TTS is unreachable and the offline voice {local} is not downloaded. "
                                       "Pick it once in the voice menu to read offline.") from exc
                store.log_error(f"Edge TTS failed for {voice}; reading with {local} instead", exc)
                done = _piper(speech, text, local, rate, clip)
        if not done:
            outcome = "cancelled"
    except Exception as exc:
        outcome = f"failed ({type(exc).__name__})"
        if fallback and not speech.count and clip.live() and not is_disabled(fallback) and not _must_ask(fallback, clip):
            store.log_error(f"{voice} failed; reading with the main voice {fallback} instead", exc)
            speech.lines = []
            # The player changes the speed of system and NeuTTS voices itself, so do not apply it twice.
            _produce(speech, text, fallback, "+0%" if voice.startswith(("system:", "neutts:")) else rate, clip, ffmpeg)
            return
        if clip.current():
            if voice.startswith(("kokoro:", "neutts:", "system:")):
                prior = store.read_status("setup")
                if prior.get("phase") != "error" or prior.get("voice") != voice:
                    store.write_status("setup", {"phase": "error", "voice": voice,
                        "message": "Check the selected local voice, runtime and ffmpeg, then retry."})
            store.log_error(f"Speech synthesis failed ({speech.engine or voice})",
                            exc if store.load_state().get("record_history", True) else None)
    finally:
        if not speech.finished:
            speech.finish()
        first = f"{speech.first_after:.1f}s" if speech.first_after is not None else "never"
        store.log_event(
            f"synthesis {outcome} with {speech.engine or voice}: {speech.count} sentences, "
            f"{speech.seconds:.1f}s of audio in {time.monotonic() - started:.1f}s, first after {first}"
        )


# --- Piper ---------------------------------------------------------------------------------


def piper_dir():
    return store.HERE / "piper"


def piper_python():
    venv = piper_dir() / "venv"
    return venv / "Scripts" / "python.exe" if os.name == "nt" else venv / "bin" / "python"


def piper_model(name):
    return piper_dir() / "voices" / f"{name}.onnx"


KEEP_RECENT_VOICES = 2  # besides the current one
KEEP_VOICE_DAYS = 7


def prune_voices(keep):
    """Delete downloaded Piper voices nobody uses, so trying voices does not pile up hundreds of
    megabytes. Keeps `keep` (the current voice) and up to KEEP_RECENT_VOICES others used in the
    last KEEP_VOICE_DAYS days. A model's modified time is its last use. With a voice per workspace
    on, their voices and the main voice stay too. Returns removed names."""
    folder = piper_dir() / "voices"
    state = store.load_state()
    own = workspace_voices.assigned(state)
    used = {keep, *(v[len(PIPER_PREFIX):] for v in [*own, str(state.get("voice") or "")] if own and is_piper(v))}
    try:
        models = [p for p in folder.glob("*.onnx") if p.stem not in used]
    except OSError:
        return []
    models.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    cutoff = time.time() - KEEP_VOICE_DAYS * 86400
    kept = [p for p in models if p.stat().st_mtime >= cutoff][:KEEP_RECENT_VOICES]
    removed = []
    for model in models:
        if model in kept:
            continue
        for path in (model, model.with_suffix(".onnx.json")):
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
        removed.append(model.stem)
    if removed:
        store.log_event(f"removed unused Piper voices: {', '.join(sorted(removed))}")
    return removed


def _voice_ready(name):
    model = piper_model(name)
    return model.is_file() and model.with_suffix(".onnx.json").is_file()


def _run(cmd, what, timeout=1200):
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, **_quiet())
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()[-600:]
        raise RuntimeError(f"{what} failed (exit {proc.returncode}): {detail}")


def _find_uv():
    found = shutil.which("uv")
    if found:
        return found
    home = pathlib.Path.home()
    for path in (home / ".local" / "bin" / "uv", home / ".cargo" / "bin" / "uv", pathlib.Path("/opt/homebrew/bin/uv")):
        if path.is_file():
            return str(path)
    return ""


def _find_python():
    """A Python that the local engines support, as a command list; [] if none."""
    for version in PYTHON_VERSIONS:
        if os.name == "nt":
            if shutil.which("py") and subprocess.run(
                ["py", f"-{version}", "-c", ""], capture_output=True, **_quiet()
            ).returncode == 0:
                return ["py", f"-{version}"]
            continue
        found = shutil.which(f"python{version}")
        for path in (found, f"/opt/homebrew/bin/python{version}", f"/usr/local/bin/python{version}"):
            if path and pathlib.Path(path).is_file():
                return [path]
    return []


def pip_install(python):
    """The command that installs packages into the environment of `python`."""
    uv = _find_uv()
    return [uv, "pip", "install", "--python", str(python)] if uv else [str(python), "-m", "pip", "install", "-q"]


def create_runtime(env, python, packages, label, version="3.12"):
    """Create the isolated environment `env` and install the pinned `packages` of an engine in it."""
    uv = _find_uv()
    if uv:
        venv = [uv, "venv", "--allow-existing", "--python", version]
    else:
        base = _find_python()
        if not base:
            raise RuntimeError(f"{label} needs uv or Python 3.11 to 3.14 to install, and neither was found")
        venv = [*base, "-m", "venv"]
    _run([*venv, str(env)], f"Creating the {label} environment")
    _run([*pip_install(python), *packages], f"Installing {label}")


# Pinned versions: alignment extra adds `onnx`, which lets Piper report phoneme timings.
PIPER_PACKAGES = ("piper-tts[alignment]==1.9.2", "onnx==1.24.0")


def _has_alignments():
    venv = piper_dir() / "venv"
    return any(venv.glob("lib/python*/site-packages/onnx/__init__.py")) or (venv / "Lib" / "site-packages" / "onnx").is_dir()


def add_alignments_later():
    """Runtimes installed before word timing lack `onnx`: add it once, in the background. Until
    it is there, Piper plays as before and the transcript gets a sentence cue, not word timing."""
    marker = piper_dir() / ".alignment-tried"
    if not piper_python().is_file() or _has_alignments() or marker.exists():
        return
    try:
        marker.write_text(str(time.time()), encoding="ascii")
    except OSError:
        return

    def install():
        try:
            _run([*pip_install(piper_python()), *PIPER_PACKAGES], "Adding Piper alignments")
            store.log_event("Piper word timing installed (onnx)")
        except Exception as exc:
            store.log_error("Could not add Piper word timing; reading continues without it", exc)

    threading.Thread(target=install, daemon=True).start()


def _install_runtime():
    venv = piper_dir() / "venv"
    store.log_event("installing the Piper runtime (first use only)")
    started = time.monotonic()
    shutil.rmtree(venv, ignore_errors=True)
    try:
        create_runtime(venv, piper_python(), PIPER_PACKAGES, "Piper", PYTHON_VERSIONS[0])
    except Exception:
        shutil.rmtree(venv, ignore_errors=True)  # retry from scratch next time
        raise
    store.log_event(f"Piper runtime installed in {time.monotonic() - started:.0f}s")


def _voice_relpath(name, suffix):
    """Relative path of a Piper voice file, e.g. en/en_US/lessac/medium/en_US-lessac-medium.onnx."""
    if not PIPER_ID.fullmatch(name):
        raise ValueError(f"{name!r} is not a Piper voice name. Choose a voice from the Piper catalog")
    lang, *speaker, quality = name.split("-")
    return "/".join([lang.split("_")[0], lang, "-".join(speaker), quality, name + suffix])


def _voice_url(name, suffix):
    """Pinned Hugging Face URL of a Piper voice file."""
    return f"{PIPER_VOICES_URL}/{urllib.parse.quote(_voice_relpath(name, suffix))}"


def _file_md5(path):
    digest = hashlib.md5()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _piper_voices_index():
    """Cached rhasspy/piper-voices voices.json at PIPER_VOICES_REVISION, verified by SHA-256."""
    index = piper_dir() / f"voices-{PIPER_VOICES_REVISION[:12]}.json"
    if not local_voices.verified(index, PIPER_VOICES_INDEX_SHA256):
        _fetch(f"{PIPER_VOICES_URL}/voices.json", index,
               valid=lambda path: local_voices.verified(path, PIPER_VOICES_INDEX_SHA256))
    return json.loads(index.read_text(encoding="utf-8"))


def _fetch_voice_file(name, suffix, entry, target, on_progress=None):
    """Download one file of a Piper voice, checked against its size and digest in the pinned index."""
    relpath = _voice_relpath(name, suffix)
    meta = entry["files"].get(relpath)
    if not meta:
        raise RuntimeError(f"Piper voice file {relpath} is not listed in the pinned catalog")
    _fetch(_voice_url(name, suffix), target, on_progress,
           lambda path: path.stat().st_size == meta["size_bytes"] and _file_md5(path) == meta["md5_digest"])


def _fetch(url, target, on_progress=None, valid=None):
    """Download to `target` through a .part file, reporting progress from 0 to 1. `target` only
    appears once `valid(part)` accepts the content, so a file in place is always a checked one."""
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_name(target.name + ".part")
    try:
        with urllib.request.urlopen(url, timeout=30) as response, open(part, "wb") as out:
            total = int(response.headers.get("Content-Length") or 0)
            done = 0
            last = 0.0
            while True:
                chunk = response.read(256 * 1024)
                if not chunk:
                    break
                out.write(chunk)
                done += len(chunk)
                if on_progress and total and time.monotonic() - last > 0.25:
                    last = time.monotonic()
                    on_progress(done / total)
        if valid and not valid(part):
            raise RuntimeError(f"Checksum mismatch for {target.name}. Check your network and retry")
        os.replace(part, target)
    finally:
        part.unlink(missing_ok=True)


def _download_voice(name):
    store.log_event(f"downloading Piper voice {name} (first use only)")
    started = time.monotonic()
    model = piper_model(name)
    entry = _piper_voices_index().get(name)
    if not isinstance(entry, dict):
        raise ValueError(f"{name!r} is not in the pinned Piper voice catalog")

    def progress(fraction):
        store.write_status("setup", {"phase": "downloading", "voice": PIPER_PREFIX + name, "progress": round(fraction, 3)})

    progress(0.0)
    _fetch_voice_file(name, ".onnx.json", entry, model.with_suffix(".onnx.json"))
    _fetch_voice_file(name, ".onnx", entry, model, progress)
    store.log_event(f"Piper voice {name} downloaded in {time.monotonic() - started:.0f}s")


def ensure_piper(name):
    """Install the Piper runtime and voice `name` if missing; returns the model path."""
    if not PIPER_ID.fullmatch(name):
        raise ValueError(f"{name!r} is not a Piper voice name. Choose a voice from the Piper catalog")
    if piper_python().is_file() and _voice_ready(name):
        return piper_model(name)
    piper_dir().mkdir(parents=True, exist_ok=True)
    voice = PIPER_PREFIX + name
    with store.file_lock(piper_dir() / ".setup.lock", attempts=None):
        try:
            if not piper_python().is_file():
                store.write_status("setup", {"phase": "installing", "voice": voice})
                _install_runtime()
            if not _voice_ready(name):
                _download_voice(name)
        except Exception as exc:
            store.write_status("setup", {"phase": "error", "voice": voice, "message": f"Could not set up {name}: {exc}"[:300]})
            raise
        store.write_status("setup", {"phase": "ready", "voice": voice})
    return piper_model(name)


def _read_exact(stream, size):
    data = b""
    while len(data) < size:
        part = stream.read(size - len(data))
        if not part:
            break
        data += part
    return data


def _piper(speech, text, voice, rate, clip):
    name = voice[len(PIPER_PREFIX):]
    speech.engine = f"Piper {name}"
    model = ensure_piper(name)
    try:
        os.utime(model)  # marks the voice as used, for prune_voices
    except OSError:
        pass
    prune_voices(keep=name)
    if getattr(clip, "source", "") not in store.AUTOMATIC:  # an automatic reply installs nothing
        add_alignments_later()
    script = pathlib.Path(__file__).resolve().with_name("piper_synth.py")
    length_scale = 1.0 / rate_multiplier(rate)
    return _framed(speech, text, [str(piper_python()), str(script), str(model), f"{length_scale:.4f}"], clip)


def _read_header(speech, stream):
    """Read the JSON header line of a framed stream."""
    header = stream.readline()
    if not header:
        raise RuntimeError(f"{speech.engine} did not start")
    info = json.loads(header)
    speech.sample_rate = int(info["sample_rate"])
    return info


def _read_sentences(speech, stream, info, clip):
    """Read the (PCM, word timings) frames after the header. False when the clip was cancelled."""
    while True:
        head = _read_exact(stream, 4)
        if not head:
            break
        size = struct.unpack(">I", head)[0]
        pcm = _read_exact(stream, size)
        if not size or len(pcm) < size:
            raise RuntimeError(f"{speech.engine} stopped mid-sentence")
        words = _read_timing(stream, speech, speech.count) if info.get("timings") else None
        if not clip.live():
            return False
        speech.put(pcm, words)
    if speech.count != len(speech.lines):
        raise RuntimeError(f"{speech.engine} returned incomplete speech")
    return True


def _neutts_warm(speech, text, command, clip):
    """Read through the warm NeuTTS helper instead of a new process."""
    python, script, model_dir, speaker, lang = command
    speech.lines = sentences(text)
    speech.expected = len(speech.lines)
    sock, token = local_voices.connect_neutts_daemon(python, script, model_dir)
    with sock, sock.makefile("rb") as reader:
        sock.settimeout(5)  # the header comes at once: a helper that hangs is given up on quickly
        request = {"token": token, "cmd": "synth", "speaker": speaker, "lang": lang, "lines": speech.lines}
        sock.sendall(json.dumps(request).encode("ascii") + b"\n")
        info = _read_header(speech, reader)
        sock.settimeout(60)
        return _read_sentences(speech, reader, info, clip)


def _neutts(speech, text, voice, clip):
    speech.engine = voice
    cmd = local_voices.ensure_neutts(voice)
    if store.load_state().get("keep_neutts_warm", False):
        try:
            return _neutts_warm(speech, text, cmd, clip)
        except Exception as exc:
            if speech.count or not clip.live():
                raise
            store.log_error("Warm NeuTTS helper failed; falling back to one-shot synthesis", exc)
            speech.lines = []
    return _framed(speech, text, cmd, clip)


def _framed(speech, text, command, clip):
    speech.lines = sentences(text)
    speech.expected = len(speech.lines)
    proc = subprocess.Popen(
        command,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        **_quiet(),
    )
    try:
        proc.stdin.write(json.dumps(speech.lines).encode("ascii"))
        proc.stdin.close()
        if not _read_sentences(speech, proc.stdout, _read_header(speech, proc.stdout), clip):
            return False
        if proc.wait() != 0:
            raise RuntimeError(f"{speech.engine} returned incomplete speech")
        return True
    finally:
        proc.stdout.close()
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def _read_timing(stream, speech, index):
    """The word starts framed after a sentence's PCM; None unless they fit its line."""
    head = _read_exact(stream, 4)
    if len(head) < 4:
        raise RuntimeError(f"{speech.engine} stopped mid-sentence")
    size = struct.unpack(">I", head)[0]
    raw = _read_exact(stream, size)
    if len(raw) < size:
        raise RuntimeError(f"{speech.engine} stopped mid-sentence")
    try:
        words = json.loads(raw) if size else None
    except ValueError:
        return None
    line = speech.lines[index] if index < len(speech.lines) else ""
    if not isinstance(words, list) or len(words) != len(line.split()) or not all(isinstance(w, (int, float)) for w in words):
        return None
    return [float(w) for w in words]


# --- Edge TTS ------------------------------------------------------------------------------


def _cache_dir():
    return store.HERE / ".voice-cache"


def _cache_paths(text, voice, rate):
    key = hashlib.sha1(f"{voice}\n{rate}\n{text}".encode("utf-8")).hexdigest()
    return _cache_dir() / f"{key}.mp3", _cache_dir() / f"{key}.json"


def _save_cache(mp3_path, meta_path, audio, starts, lines, words=None):
    try:
        _cache_dir().mkdir(exist_ok=True)
        mp3_path.write_bytes(bytes(audio))
        meta_path.write_text(json.dumps({"starts": starts, "lines": lines, "words": words}), encoding="utf-8")
        entries = sorted(_cache_dir().glob("*.mp3"), key=lambda p: p.stat().st_mtime, reverse=True)
        for old in entries[CACHE_ENTRIES:]:
            old.unlink(missing_ok=True)
            old.with_suffix(".json").unlink(missing_ok=True)
    except OSError as exc:
        store.log_error("Could not cache Edge audio", exc)


def _offset_bytes(seconds):
    return int(seconds * EDGE_SAMPLE_RATE) * 2


def _decode_args(ffmpeg):
    return [
        ffmpeg, "-hide_banner", "-loglevel", "error", "-probesize", "32", "-analyzeduration", "0",
        "-f", "mp3", "-i", "pipe:0", "-f", "s16le", "-ar", str(EDGE_SAMPLE_RATE), "-ac", "1",
        "-flush_packets", "1", "pipe:1",
    ]


class _Decoder:
    """Decodes Edge's MP3 stream to PCM as it arrives."""

    def __init__(self, ffmpeg):
        self.proc = subprocess.Popen(
            _decode_args(ffmpeg), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, **_quiet()
        )
        self.pcm = bytearray()
        self._lock = threading.Lock()
        self._reader = threading.Thread(target=self._read, daemon=True)
        self._reader.start()

    def _read(self):
        read = getattr(self.proc.stdout, "read1", None) or self.proc.stdout.read
        while True:
            data = read(65536)
            if not data:
                break
            with self._lock:
                self.pcm.extend(data)

    def write(self, data):
        self.proc.stdin.write(data)
        self.proc.stdin.flush()

    def length(self):
        with self._lock:
            return len(self.pcm)

    def slice(self, start, end=None):
        with self._lock:
            return bytes(self.pcm[start:end])

    def close(self):
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        self._reader.join(timeout=30)
        if self.proc.poll() is None:
            self.proc.kill()
        self.proc.wait()


def _split(pcm, starts, keep_empty=False):
    """Cut PCM at sentence starts; the pieces always add up to the whole. With `keep_empty`
    there is one piece per start, a sentence with no audio of its own getting a short silence."""
    if keep_empty:
        cuts = [0] + [min(len(pcm), max(0, _offset_bytes(s))) for s in starts[1:]] + [len(pcm)]
        cuts = [max(cuts[:i + 1]) for i in range(len(cuts))]
        return [pcm[a:b] or _GAP for a, b in zip(cuts, cuts[1:])]
    cuts = [0] + [_offset_bytes(s) for s in starts[1:] if 0 < _offset_bytes(s) < len(pcm)] + [len(pcm)]
    return [pcm[a:b] for a, b in zip(cuts, cuts[1:]) if b > a]


_GAP = b"\0\0" * (EDGE_SAMPLE_RATE // 50)  # 20 ms: a sentence Edge gave no words of its own


def _valid_words(words, line):
    if not isinstance(words, list) or len(words) != len(str(line).split()):
        return None
    if not all(isinstance(w, (int, float)) for w in words):
        return None
    return [float(w) for w in words]


def _communicate(edge_tts, text, voice, rate):
    """Edge with word boundary events (edge-tts 7 sends sentence boundaries unless asked)."""
    try:
        return edge_tts.Communicate(text, voice, rate=rate, boundary="WordBoundary")
    except TypeError:  # edge-tts 6 has no `boundary` and always sends word boundaries
        return edge_tts.Communicate(text, voice, rate=rate)


def _edge(speech, text, voice, rate, clip, ffmpeg):
    import edge_tts

    speech.engine = f"Edge {voice}"
    speech.sample_rate = EDGE_SAMPLE_RATE
    if not ffmpeg:
        raise RuntimeError("ffmpeg was not found; it comes with FFmpeg, next to ffplay")
    initial = store.load_state()
    mp3_path, meta_path = _cache_paths(text, voice, rate)
    if mp3_path.is_file() and meta_path.is_file():
        metadata = json.loads(meta_path.read_text(encoding="utf-8"))
        starts = metadata["starts"]
        decoded = subprocess.run(_decode_args(ffmpeg), input=mp3_path.read_bytes(), capture_output=True, **_quiet())
        if decoded.returncode == 0 and decoded.stdout:
            speech.engine += " (cached)"
            os.utime(mp3_path)
            chunks = _split(decoded.stdout, starts, keep_empty=True)
            labels = metadata.get("lines") or []
            # Audio cached before one row per sentence is fetched again, so rows always match.
            if labels == sentences(text) and len(labels) == len(chunks):
                speech.lines = labels
                words = metadata.get("words")
                if not isinstance(words, list) or len(words) != len(chunks):
                    words = [None] * len(chunks)
                for index, pcm in enumerate(chunks):
                    if not clip.live():
                        return False
                    speech.put(pcm, _valid_words(words[index], labels[index]))
                return True
            speech.engine = speech.engine[:-len(" (cached)")]

    decoder = _Decoder(ffmpeg)
    audio = bytearray()
    candidates = sentences(text) or [text.strip()]
    speech.expected = len(candidates)
    aligner = timing.Aligner(candidates)
    heard_words = [False]  # word boundaries arrived: timing is real, not only sentence starts
    starts = [0.0]  # audio start of each sentence sent to the player
    groups = []  # closed sentences: (first line, end line) of `candidates`
    first = [0]  # first line of the sentence still open
    emitted = [0]
    word_lists = []

    def line_start(index):
        known = [s for s in aligner.starts[index] if s is not None]
        return min(known) if known else None

    def close(upto):
        groups.append((first[0], upto))
        first[0] = upto

    def emit(index, pcm):
        pcm = pcm or _GAP
        lo, hi = groups[index]
        label = " ".join(candidates[lo:hi])
        words = None
        if heard_words[0]:
            words = timing.relative(timing.fill([w for line in aligner.starts[lo:hi] for w in line]), starts[index])
        speech.lines.append(label)
        word_lists.append(words)
        speech.put(pcm, words)

    def emit_ready():
        # Sentence i is [starts[i], starts[i + 1]); send it once it is decoded to its end.
        while emitted[0] < len(groups) and emitted[0] + 1 < len(starts):
            end = _offset_bytes(starts[emitted[0] + 1])
            if decoder.length() < end:
                break
            emit(emitted[0], decoder.slice(_offset_bytes(starts[emitted[0]]), end))
            emitted[0] += 1

    def boundary(seconds, word):
        placed = aligner.feed(seconds, word)
        if placed is None or placed[0] <= first[0]:
            return
        begin = line_start(placed[0])
        if begin is None:
            return
        begin = max(begin, starts[-1])
        # One row per sentence: a sentence Edge gave no words of its own still gets its row.
        while first[0] < placed[0]:
            close(first[0] + 1)
            starts.append(begin)

    async def stream():
        parts = _communicate(edge_tts, text, voice, rate).stream().__aiter__()
        while True:
            try:
                part = await asyncio.wait_for(parts.__anext__(), timeout=IDLE_TIMEOUT)
            except StopAsyncIteration:
                return True
            if not clip.live():
                return False
            if part["type"] == "audio":
                audio.extend(part["data"])
                decoder.write(part["data"])
            elif part["type"] in ("WordBoundary", "SentenceBoundary"):
                if part["type"] == "WordBoundary":
                    heard_words[0] = True
                boundary(part["offset"] / 10_000_000, part.get("text", ""))
            emit_ready()

    try:
        finished = asyncio.run(stream())
    finally:
        decoder.close()
    if not finished:
        return False
    if not audio:
        raise RuntimeError("Edge TTS sent no audio")
    # Sentences after the last word Edge reported get a row of their own with a short silence.
    end = decoder.length() / 2 / EDGE_SAMPLE_RATE
    while first[0] < len(candidates) - 1:
        close(first[0] + 1)
        starts.append(max(end, starts[-1]))
    close(len(candidates))
    emit_ready()
    emit(emitted[0], decoder.slice(_offset_bytes(starts[emitted[0]])))  # the last sentence runs to the end of the audio
    with store.state_lock():
        current = store.load_state()
        if (initial.get("record_history", True) and current.get("record_history", True)
                and initial.get("history_epoch") == current.get("history_epoch")):
            _save_cache(mp3_path, meta_path, audio, starts, speech.lines, word_lists)
    return True
