"""Offline system voices and the isolated Kokoro and NeuTTS runtimes."""
import hashlib
import json
import os
import pathlib
import platform
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import zipfile

import store

VOICES = (
    "af_heart", "af_alloy", "af_aoede", "af_bella", "af_jessica", "af_kore", "af_nicole", "af_nova",
    "af_river", "af_sarah", "af_sky", "am_adam", "am_echo", "am_eric", "am_fenrir", "am_liam",
    "am_michael", "am_onyx", "am_puck", "am_santa",
    "bf_alice", "bf_emma", "bf_isabella", "bf_lily", "bm_daniel", "bm_fable", "bm_george", "bm_lewis",
    "zf_xiaobei", "zf_xiaoni", "zf_xiaoxiao", "zf_xiaoyi", "zm_yunjian", "zm_yunxi", "zm_yunxia", "zm_yunyang",
    "ef_dora", "em_alex", "em_santa", "ff_siwis", "hf_alpha", "hf_beta", "hm_omega", "hm_psi",
    "if_sara", "im_nicola", "pf_dora", "pm_alex", "pm_santa",
)
# Japanese voices are left out: Kokoro needs a separate Japanese G2P package (misaki[ja]) for
# them, and through eSpeak they read kanji as "Chinese letter".
KOKORO_LANGUAGES = {
    "af": "en-US", "am": "en-US", "bf": "en-GB", "bm": "en-GB",
    "zf": "zh-CN", "zm": "zh-CN", "ef": "es-ES", "em": "es-ES", "ff": "fr-FR",
    "hf": "hi-IN", "hm": "hi-IN", "if": "it-IT", "im": "it-IT", "pf": "pt-BR", "pm": "pt-BR",
}
# The eSpeak language kokoro_synth.py phonemizes each voice's text with (same keys).
KOKORO_ESPEAK = {
    "af": "en-us", "am": "en-us", "bf": "en-gb", "bm": "en-gb", "zf": "cmn", "zm": "cmn",
    "ef": "es", "em": "es", "ff": "fr-fr", "hf": "hi", "hm": "hi", "if": "it", "im": "it",
    "pf": "pt-br", "pm": "pt-br",
}
ASSETS = {
    "kokoro-v1.0.int8.onnx": "6e742170d309016e5891a994e1ce1559c702a2ccd0075e67ef7157974f6406cb",
    "voices-v1.0.bin": "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d",
}
BASE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"
PACKAGE = "kokoro-onnx==0.6.1"
# `onnx` adds the duration output that gives word timing (see kokoro_timed.py).
PACKAGES = (PACKAGE, "onnx==1.24.0")
MODEL = "kokoro-v1.0.int8.onnx"
TIMED_MODEL = "kokoro-v1.0.int8.timed.onnx"

# --- NeuTTS Mini 1 -------------------------------------------------------------------------

# Built-in + extra pre-encoded NeuTTS Mini 1 voices: (speaker, label, locale, neutts language, gender).
NEUTTS_VOICES = (
    ("amelia", "Amelia", "en-US", "en", "Female"),
    ("oscar", "Oscar", "en-US", "en", "Male"),
    ("sylvia", "Sylvia", "en-US", "en", "Female"),
    ("celine", "Celine", "en-US", "en", "Female"),
    ("maria", "Maria", "en-US", "en", "Female"),
    ("john", "John", "en-US", "en", "Male"),
    ("phil", "Phil", "en-US", "en", "Male"),
    ("mike", "Mike", "en-US", "en", "Male"),
    ("cori", "Cori", "en-GB", "en", "Female"),
    ("helen", "Helen", "en-GB", "en", "Female"),
    ("oliver", "Oliver", "en-GB", "en", "Male"),
    ("george", "George", "en-GB", "en", "Male"),
    ("arthur", "Arthur", "en-GB", "en", "Male"),
    ("camille", "Camille", "fr-FR", "fr", "Female"),
    ("chloe", "Chloe", "fr-FR", "fr", "Female"),
    ("louis", "Louis", "fr-FR", "fr", "Male"),
    ("lena", "Lena", "de-DE", "de", "Female"),
    ("jonas", "Jonas", "de-DE", "de", "Male"),
    ("felix", "Felix", "de-DE", "de", "Male"),
    ("lucia", "Lucia", "es-ES", "es", "Female"),
    ("carmen", "Carmen", "es-ES", "es", "Female"),
    ("diego", "Diego", "es-ES", "es", "Male"),
    ("giulia", "Giulia", "it-IT", "it", "Female"),
    ("marco", "Marco", "it-IT", "it", "Male"),
    ("beatriz", "Beatriz", "pt-BR", "pt", "Female"),
    ("rafael", "Rafael", "pt-BR", "pt", "Male"),
    ("haruka", "Haruka", "ja-JP", "ja", "Female"),
    ("kenji", "Kenji", "ja-JP", "ja", "Male"),
    ("minji", "Minji", "ko-KR", "ko", "Female"),
    ("junho", "Junho", "ko-KR", "ko", "Male"),
    ("mei", "Mei", "zh-CN", "zh", "Female"),
    ("wei", "Wei", "zh-CN", "zh", "Male"),
    ("hao", "Hao", "zh-CN", "zh", "Male"),
)
NEUTTS_EXTRA_VOICES = frozenset({
    "sylvia", "celine", "maria", "john", "phil", "mike",
    "cori", "helen", "oliver", "george", "arthur",
})
NEUTTS_MAP = {speaker: (label, locale, lang, gender) for speaker, label, locale, lang, gender in NEUTTS_VOICES}
NEUTTS_LANGUAGES = {speaker: locale for speaker, _, locale, _, _ in NEUTTS_VOICES}
NEUTTS_PACKAGE = "neutts==2.0.1"
NEUTTS_BASE = "https://github.com/janvier-s/agent-voice-models/releases/download/neutts-mini-1-0d00c58/"
NEUTTS_EN_VOICES_URL = "https://github.com/janvier-s/agent-voice-models/releases/download/neutts-en-voices-v1/neutts-en-voices.zip"
NEUTTS_COREML_ARCHIVE = "neutts-coreml.zip"
NEUTTS_JAPANESE_ARCHIVE = "neutts-japanese.zip"
NEUTTS_EN_VOICES_ARCHIVE = "neutts-en-voices.zip"
# SHA-256 of every release asset the plugin downloads. The archives are optional parts.
NEUTTS_ASSETS = {
    "neutts-backbone-q8_0.gguf": "03385d49ed39ff33cb560cb996b4d687c2bd504d9f9cc4bc1e829ee6deb7c119",
    "neutts-decoder-q8_0.gguf": "3d08dd4dc9ba827b15aa14dc6e3f84bf5fee78d72f4e70ceb204090025bdc72d",
    "config.json": "ec547e9ac8d964987062919bbc89c9d5145ca7190f8dd7f517041ec6805ee574",
    "LICENSE": "bd94b97b12bd2f5f70a2d54b51e74a4a9cc057f18684f51492b51f2a8fef2fe9",
    "THIRD_PARTY_NOTICES.md": "2de9fcd01bab616fcd49dd545659d0e69a95f0823d5e7b6d6376a074983fc32c",
    NEUTTS_COREML_ARCHIVE: "a987ca8972aa0d39ec27d2ab50a57fe226adfe8877dd0ca32825b4e73066869f",
    NEUTTS_JAPANESE_ARCHIVE: "d71c36405edd5aac6370725ed2155e915961da2a4f508d7b4f96b61bc2c80507",
    NEUTTS_EN_VOICES_ARCHIVE: "3af4c59a5bae711a6fe75ed8711801cae2aee630c6e83c9bcd25041c40146c06",
}
NEUTTS_CORE_FILES = tuple(name for name in NEUTTS_ASSETS if not name.endswith(".zip"))


def verified(path, digest):
    if not path.is_file():
        return False
    sha = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            sha.update(chunk)
    return sha.hexdigest() == digest


def kokoro_installed():
    """The runtime and both model files are there (their checksums are checked on use)."""
    root = store.HERE / "kokoro"
    return (root / PACKAGE).is_file() and all((root / name).is_file() for name in ASSETS)


def _add_timing(python, root):
    """Write the timed copy of the model once. Without it Kokoro still reads, with no word highlight."""
    timed = root / TIMED_MODEL
    if timed.is_file():
        return
    import engines
    try:
        engines._run([str(python), str(pathlib.Path(__file__).with_name("kokoro_timed.py")),
                      str(root / MODEL), str(timed)], "Adding Kokoro word timing")
        store.log_event("Kokoro word timing added")
    except Exception as exc:
        timed.unlink(missing_ok=True)
        store.log_error("Could not add Kokoro word timing; Kokoro reads without word highlight", exc)


def ensure_kokoro(voice):
    import engines
    root = store.HERE / "kokoro"
    root.mkdir(exist_ok=True)
    env = root / "venv"
    python = env / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    marker = root / PACKAGE

    def progress(phase, **data):
        store.write_status("setup", dict(phase=phase, voice=voice, **data))

    with store.file_lock(root / ".setup.lock", attempts=None):
        try:
            if voice[7:] not in VOICES:
                raise ValueError("Choose an installed Kokoro voice from the voice menu")
            if not python.exists() or not marker.exists():
                progress("installing")
                marker.unlink(missing_ok=True)
                engines.create_runtime(env, python, PACKAGES, "Kokoro")
                engines._run([str(python), "-c", "from kokoro_onnx import Kokoro"], "Checking Kokoro")
                marker.touch()
            for index, (name, digest) in enumerate(ASSETS.items()):
                path = root / name
                if verified(path, digest):
                    continue
                def update(fraction):
                    progress("downloading", progress=(index + fraction) / len(ASSETS))
                update(0)
                engines._fetch(BASE + name, path, update, lambda part: verified(part, digest))
            _add_timing(python, root)
            progress("ready")
            return [str(python), str(pathlib.Path(__file__).with_name("kokoro_synth.py")), str(root), voice[7:],
                    KOKORO_ESPEAK[voice[7:9]]]
        except Exception as exc:
            progress("error", message=("Kokoro could not be set up. Check that uv (or Python 3.12) is installed "
                                       f"and that you are online, then pick the voice again to retry. Details: {exc}")[:300])
            raise


def _macos_major():
    try:
        return int((platform.mac_ver()[0] or "0").split(".", 1)[0])
    except ValueError:
        return 0


def neutts_supported():
    """True where neutts has a prebuilt engine: Apple Silicon with macOS 13+, Linux x64/arm64, Win64."""
    arch = platform.machine().lower()
    if sys.platform == "darwin":
        return arch in ("arm64", "aarch64") and _macos_major() >= 13
    if sys.platform.startswith("linux"):
        return arch in ("x86_64", "amd64", "aarch64", "arm64")
    if sys.platform == "win32":
        return arch in ("amd64", "x86_64")
    return False


def neutts_wants_coreml():
    """Apple Neural Engine acceleration requires Apple Silicon M2+ (FEAT_I8MM) on macOS 14+."""
    if sys.platform != "darwin" or not neutts_supported() or _macos_major() < 14:
        return False
    try:
        proc = subprocess.run(["/usr/sbin/sysctl", "-n", "hw.optional.arm.FEAT_I8MM"],
                              capture_output=True, text=True, timeout=5)
        return proc.stdout.strip() == "1"
    except (OSError, subprocess.SubprocessError):
        return False


def _neutts_python():
    env = store.HERE / "neutts" / "venv"
    return env / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def _neutts_extra_ready(model, speaker):
    return (speaker not in NEUTTS_EXTRA_VOICES
            or ((model / "voices" / f"{speaker}.mtv").is_file() and (model / "voices" / "voices.json").is_file()))


def neutts_installed(voice):
    """The runtime and the model files `voice` needs are there (checked when they were downloaded)."""
    root = store.HERE / "neutts"
    model = root / "model"
    speaker = voice[7:]
    _, _, lang, _ = NEUTTS_MAP[speaker]
    return (neutts_supported() and _neutts_python().is_file() and (root / NEUTTS_PACKAGE).is_file()
            and all((model / name).is_file() for name in NEUTTS_CORE_FILES)
            and (lang != "ja" or (model / "japanese").is_dir())
            and _neutts_extra_ready(model, speaker))


def _safe_extract_zip(archive, target_dir):
    """Extract a zip archive into `target_dir`, refusing any path outside it."""
    dest = target_dir.resolve()
    with zipfile.ZipFile(archive) as zf:
        for member in zf.infolist():
            out = (dest / member.filename).resolve()
            if out != dest and dest not in out.parents:
                raise RuntimeError(f"Unsafe path in archive: {member.filename}")
        zf.extractall(dest)


def _install_archive(name, model, on_progress):
    """Download and unpack one archive next to the model, then move its folders into place: an
    interrupted setup never leaves a folder that looks complete."""
    import engines
    url = NEUTTS_EN_VOICES_URL if name == NEUTTS_EN_VOICES_ARCHIVE else NEUTTS_BASE + name
    with tempfile.TemporaryDirectory(prefix=".unpack-", dir=model.parent) as folder:
        archive = pathlib.Path(folder) / name
        engines._fetch(url, archive, on_progress, lambda part: verified(part, NEUTTS_ASSETS[name]))
        unpacked = pathlib.Path(folder) / "files"
        unpacked.mkdir()
        _safe_extract_zip(archive, unpacked)
        for item in unpacked.iterdir():
            shutil.rmtree(model / item.name, ignore_errors=True)
            os.replace(item, model / item.name)


def ensure_neutts(voice):
    """Install the isolated NeuTTS runtime and download weights on first use (no HF account needed)."""
    import engines
    if not neutts_supported():
        raise RuntimeError("NeuTTS requires Apple Silicon with macOS 13 or newer, or 64-bit Linux/Windows")
    speaker = voice[7:]
    if speaker not in NEUTTS_MAP:
        raise ValueError("Choose a NeuTTS voice from the voice menu")
    _, _, lang, _ = NEUTTS_MAP[speaker]
    root = store.HERE / "neutts"
    model = root / "model"
    python = _neutts_python()
    marker = root / NEUTTS_PACKAGE
    command = [str(python), str(pathlib.Path(__file__).with_name("neutts_synth.py")), str(model), speaker, lang]
    # Fast path once installed: skip re-hashing ~80 MB of weights on every reply.
    if neutts_installed(voice):
        return command
    model.mkdir(parents=True, exist_ok=True)

    def progress(phase, **data):
        store.write_status("setup", dict(phase=phase, voice=voice, **data))

    with store.file_lock(root / ".setup.lock", attempts=None):
        try:
            if not python.exists() or not marker.exists():
                progress("installing")
                marker.unlink(missing_ok=True)
                engines.create_runtime(root / "venv", python, [NEUTTS_PACKAGE], "NeuTTS")
                engines._run([str(python), "-c", "from neutts import NeuTTSMini"], "Checking NeuTTS")
                marker.touch()

            for leftover in root.glob(".unpack-*"):  # from a setup that was killed
                shutil.rmtree(leftover, ignore_errors=True)
            steps = [name for name in NEUTTS_CORE_FILES if not verified(model / name, NEUTTS_ASSETS[name])]
            if lang == "ja" and not (model / "japanese").is_dir():
                steps.append(NEUTTS_JAPANESE_ARCHIVE)
            if not _neutts_extra_ready(model, speaker):
                steps.append(NEUTTS_EN_VOICES_ARCHIVE)
            if neutts_wants_coreml() and not any(model.glob("*.mlmodelc")):
                steps.append(NEUTTS_COREML_ARCHIVE)
            for index, name in enumerate(steps):
                def update(fraction):
                    progress("downloading", progress=round((index + fraction) / len(steps), 3))
                update(0)
                if name in NEUTTS_CORE_FILES:
                    engines._fetch(NEUTTS_BASE + name, model / name, update,
                                   lambda part: verified(part, NEUTTS_ASSETS[name]))
                    continue
                try:
                    _install_archive(name, model, update)
                except Exception as exc:
                    if name != NEUTTS_COREML_ARCHIVE:
                        raise
                    store.log_error("Core ML acceleration files unavailable; NeuTTS will run on CPU", exc)
            progress("ready")
            return command
        except Exception as exc:
            progress("error", message=("NeuTTS could not be set up. Check that uv (or Python 3.11+) is installed "
                                       f"and that you are online, then pick the voice again to retry. Details: {exc}")[:300])
            raise


# --- Keep NeuTTS warm: a local helper that keeps the model loaded (neutts_synth.py --serve) ---
#
# neutts/.daemon.json names the one helper in use, and a helper ends as soon as that file is gone or
# names another. So nothing here ever signals a process id read from a file: after a crash or a
# restart that id may belong to any other program.

NEUTTS_DAEMON_IDLE = 600
NEUTTS_DAEMON_START = 10  # seconds a helper may take to load; it needs well under one


def _neutts_daemon_info_path():
    return store.HERE / "neutts" / ".daemon.json"


def _neutts_daemon_lock():
    return store.file_lock(store.HERE / "neutts" / ".daemon.lock", attempts=None)


def _read_neutts_daemon_info():
    try:
        data = json.loads(_neutts_daemon_info_path().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _open_daemon_socket(info, timeout=1.0):
    kind, addr = info.get("kind"), info.get("addr")
    if kind == "unix" and isinstance(addr, str):
        family = socket.AF_UNIX
    elif kind == "tcp" and isinstance(addr, int):
        family, addr = socket.AF_INET, ("127.0.0.1", addr)
    else:
        raise OSError("No NeuTTS helper")
    sock = socket.socket(family, socket.SOCK_STREAM)
    try:
        sock.settimeout(timeout)
        sock.connect(addr)
        return sock
    except BaseException:
        sock.close()
        raise


def _stop_neutts_daemon():
    """Retire the current helper, if any. The caller holds the helper lock."""
    info = _read_neutts_daemon_info()
    stopped = False
    try:
        with _open_daemon_socket(info, timeout=0.5) as sock:
            sock.sendall(json.dumps({"token": info.get("token"), "cmd": "shutdown"}).encode("ascii") + b"\n")
            stopped = bool(sock.recv(64))
    except OSError:
        pass
    _neutts_daemon_info_path().unlink(missing_ok=True)  # ends a helper that did not answer
    addr = str(info.get("addr"))
    if re.fullmatch(r"av-neutts-[0-9a-f]+\.sock", os.path.basename(addr)):  # left behind by a crash
        try:
            os.unlink(addr)
        except OSError:
            pass
    return stopped


def stop_neutts_daemon():
    """Stop the warm NeuTTS helper, waiting for one that is just starting. True if one was running."""
    if not (store.HERE / "neutts").is_dir():
        return False
    with _neutts_daemon_lock():
        return _stop_neutts_daemon()


def connect_neutts_daemon(python, script, model_dir, idle=NEUTTS_DAEMON_IDLE):
    """Return `(socket, token)` connected to the warm NeuTTS helper, starting it if needed."""
    import engines
    model = str(pathlib.Path(model_dir).resolve())
    script = pathlib.Path(script).resolve()
    code = [os.stat(path).st_mtime_ns for path in (script, script.with_name("timing.py"))]

    def running():
        info = _read_neutts_daemon_info()
        if info.get("model_dir") != model or info.get("code") != code:
            return None
        try:
            return _open_daemon_socket(info), str(info.get("token"))
        except OSError:
            return None

    found = running()
    if found:
        return found
    with _neutts_daemon_lock():
        found = running()
        if found:
            return found
        _stop_neutts_daemon()
        if not store.load_state().get("keep_neutts_warm", False):
            raise RuntimeError("Keep NeuTTS warm was turned off")
        # DETACHED_PROCESS on Windows, a session of its own elsewhere: it outlives this reply.
        detached = {"creationflags": 0x00000008} if os.name == "nt" else {"start_new_session": True}
        proc = subprocess.Popen(
            [str(python), "-B", str(script), "--serve", model, str(_neutts_daemon_info_path()), "--idle", str(idle)],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            cwd=tempfile.gettempdir(), **detached,  # not the agent's folder, which must stay free to move or delete
        )
        deadline = time.monotonic() + NEUTTS_DAEMON_START
        while time.monotonic() < deadline and proc.poll() is None:
            found = running()
            if found:
                return found
            time.sleep(0.02)
        proc.kill()  # our own child: never left loading in the background
        proc.wait()
        _stop_neutts_daemon()
    raise RuntimeError("The warm NeuTTS helper did not start")


def warm_neutts(voice):
    """Set `voice` up if needed and load its helper now, so the next reply starts at once."""
    python, script, model, _, _ = ensure_neutts(voice)
    connect_neutts_daemon(python, script, model)[0].close()


PS = """$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Speech
$s=New-Object System.Speech.Synthesis.SpeechSynthesizer
"""


def run(cmd, data=b""):
    import engines
    result = subprocess.run(cmd, input=data, capture_output=True, timeout=60, **engines._quiet())
    if result.returncode:
        raise RuntimeError(f"{cmd[0]} failed. Check the installed voice and audio tools.")
    return result.stdout


def powershell(script, data=b""):
    return run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", PS + script], data)


def espeak():
    return shutil.which("espeak-ng") or shutil.which("espeak")


def system_voices():
    if sys.platform == "darwin":
        for line in run(["say", "-v", "?"]).decode().splitlines():
            match = re.match(r"(.+?)\s+([\w-]+)\s+#", line)
            if match:
                name, lang = match.groups()
                yield name, name, lang.replace("_", "-")
    elif os.name == "nt":
        raw = powershell("""$s.GetInstalledVoices() | Where-Object Enabled | ForEach-Object {
$v=$_.VoiceInfo
Write-Output ($v.Culture.Name + '|' + $v.Name)
}""")
        for line in raw.decode("utf-8-sig").splitlines():
            lang, name = line.split("|", 1)
            yield name, name, lang
    elif espeak():
        for line in run([espeak(), "--voices"]).decode().splitlines()[1:]:
            fields = line.split()
            if len(fields) >= 5:
                lang = fields[1].split("-")
                yield fields[4], fields[3].replace("_", " "), "-".join([lang[0], *[p.upper() for p in lang[1:]]])


def catalogue():
    result = [dict(id="kokoro:" + key, label=key[3:].title(), lang=KOKORO_LANGUAGES[key[:2]],
                   engine="kokoro") for key in VOICES]
    if neutts_supported():
        result.extend(
            dict(id="neutts:" + speaker, label=label, lang=locale, engine="neutts")
            for speaker, label, locale, _, _ in NEUTTS_VOICES
        )
    try:
        seen = set()
        for key, name, lang in system_voices():
            if key not in seen:
                result.append(dict(id="system:" + key, label=name, lang=lang, engine="system"))
                seen.add(key)
    except Exception as exc:
        store.log_error("Could not list system voices", exc)
    return result


def system_audio(name, line, ffmpeg):
    with tempfile.TemporaryDirectory() as folder:
        path = pathlib.Path(folder) / "speech.wav"
        if sys.platform == "darwin":
            run(["say", "-v", name, "-o", str(path), "--data-format=LEI16@24000", "-f", "-"], line.encode())
        elif os.name == "nt":
            powershell("""$p=[Console]::In.ReadToEnd()
$p=$p | ConvertFrom-Json
$s.SelectVoice($p.name)
$s.SetOutputToWaveFile($p.path)
$s.Speak($p.line)
$s.Dispose()""", json.dumps(dict(name=name, path=str(path), line=line)).encode())
        else:
            run([espeak(), "-v", name, "-w", str(path), "--stdin"], line.encode())
        return run([ffmpeg, "-v", "error", "-i", str(path), "-ac", "1", "-ar", "24000", "-f", "s16le", "-"])
