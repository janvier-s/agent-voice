"""Offline system voices and the isolated Kokoro and NeuTTS runtimes."""
import hashlib
import json
import os
import pathlib
import platform
import re
import shutil
import signal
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

# Built-in NeuTTS Mini 1 voices: (speaker, label, locale, neutts language, gender).
NEUTTS_VOICES = (
    ("amelia", "Amelia", "en-US", "en", "Female"),
    ("oscar", "Oscar", "en-US", "en", "Male"),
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
NEUTTS_MAP = {speaker: (label, locale, lang, gender) for speaker, label, locale, lang, gender in NEUTTS_VOICES}
NEUTTS_LANGUAGES = {speaker: locale for speaker, _, locale, _, _ in NEUTTS_VOICES}
NEUTTS_PACKAGE = "neutts==2.0.1"
NEUTTS_BASE = "https://github.com/janvier-s/agent-voice-models/releases/download/neutts-mini-1-0d00c58/"
NEUTTS_CORE_FILES = (
    "neutts-backbone-q8_0.gguf",
    "neutts-decoder-q8_0.gguf",
    "config.json",
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    "SHA256SUMS",
)
# Pinned SHA-256 digests for mirrored release assets (neutts-mini-1-0d00c58).
NEUTTS_ASSETS = {
    "neutts-backbone-q8_0.gguf": "03385d49ed39ff33cb560cb996b4d687c2bd504d9f9cc4bc1e829ee6deb7c119",
    "neutts-decoder-q8_0.gguf": "3d08dd4dc9ba827b15aa14dc6e3f84bf5fee78d72f4e70ceb204090025bdc72d",
    "config.json": "ec547e9ac8d964987062919bbc89c9d5145ca7190f8dd7f517041ec6805ee574",
    "LICENSE": "bd94b97b12bd2f5f70a2d54b51e74a4a9cc057f18684f51492b51f2a8fef2fe9",
    "THIRD_PARTY_NOTICES.md": "2de9fcd01bab616fcd49dd545659d0e69a95f0823d5e7b6d6376a074983fc32c",
    "SHA256SUMS": "bb220e2abbee5c3aa02614b174b9989284e29f0146ffc053047a12144507b3c5",
    "neutts-coreml.zip": "a987ca8972aa0d39ec27d2ab50a57fe226adfe8877dd0ca32825b4e73066869f",
    "neutts-japanese.zip": "d71c36405edd5aac6370725ed2155e915961da2a4f508d7b4f96b61bc2c80507",
}
NEUTTS_COREML_ARCHIVE = "neutts-coreml.zip"
NEUTTS_JAPANESE_ARCHIVE = "neutts-japanese.zip"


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
                uv = engines._find_uv()
                if uv:
                    engines._run([uv, "venv", "--allow-existing", "--python", "3.12", str(env)], "Creating Kokoro runtime")
                    cmd = [uv, "pip", "install", "--python", str(python)]
                else:
                    base = engines._find_python()
                    if not base:
                        raise RuntimeError("Install uv or Python 3.12 and retry")
                    engines._run([*base, "-m", "venv", str(env)], "Creating Kokoro runtime")
                    cmd = [str(python), "-m", "pip", "install"]
                engines._run(cmd + list(PACKAGES), "Installing Kokoro")
                engines._run([str(python), "-c", "from kokoro_onnx import Kokoro"], "Checking Kokoro")
                marker.touch()
            for index, (name, digest) in enumerate(ASSETS.items()):
                path = root / name
                if verified(path, digest):
                    continue
                def update(fraction):
                    progress("downloading", progress=(index + fraction) / len(ASSETS))
                update(0)
                engines._fetch(BASE + name, path, update)
                if not verified(path, digest):
                    path.unlink(missing_ok=True)
                    raise RuntimeError(f"Checksum mismatch for {name}. Check your network and retry")
            _add_timing(python, root)
            progress("ready")
            return [str(python), str(pathlib.Path(__file__).with_name("kokoro_synth.py")), str(root), voice[7:],
                    KOKORO_ESPEAK[voice[7:9]]]
        except Exception as exc:
            progress("error", message=("Kokoro could not be set up. Check that uv (or Python 3.12) is installed "
                                       f"and that you are online, then pick the voice again to retry. Details: {exc}")[:300])
            raise


def neutts_supported():
    """True on platforms with a prebuilt neutts wheel (Apple Silicon macOS, Linux x64/arm64, Win64)."""
    arch = platform.machine().lower()
    if sys.platform == "darwin":
        return arch in ("arm64", "aarch64")
    if sys.platform.startswith("linux"):
        return arch in ("x86_64", "amd64", "aarch64", "arm64")
    if sys.platform == "win32":
        return arch in ("amd64", "x86_64")
    return False


def _neutts_wants_coreml():
    """Apple Neural Engine acceleration requires Apple Silicon M2+ (FEAT_I8MM) on macOS 14+."""
    if sys.platform != "darwin" or platform.machine().lower() not in ("arm64", "aarch64"):
        return False
    try:
        major = int((platform.mac_ver()[0] or "0").split(".", 1)[0])
        if major < 14:
            return False
        proc = subprocess.run(["/usr/sbin/sysctl", "-n", "hw.optional.arm.FEAT_I8MM"],
                              capture_output=True, text=True, timeout=5)
        return proc.stdout.strip() == "1"
    except (ValueError, OSError, subprocess.SubprocessError):
        return False


def _neutts_model_dir(root):
    override = os.environ.get("AGENTVOICE_NEUTTS_MODEL_DIR", "").strip()
    if override and pathlib.Path(override).is_dir():
        return pathlib.Path(override)
    return root / "model"


def _neutts_base_url():
    base = os.environ.get("AGENTVOICE_NEUTTS_BASE", "").strip() or NEUTTS_BASE
    return base if base.endswith("/") else base + "/"


def neutts_installed(voice=None):
    """True when the NeuTTS runtime and required model files for `voice` are ready on disk."""
    if not neutts_supported():
        return False
    root = store.HERE / "neutts"
    model = _neutts_model_dir(root)
    ready = (
        (root / NEUTTS_PACKAGE).is_file()
        and (model / "neutts-backbone-q8_0.gguf").is_file()
        and (model / "neutts-decoder-q8_0.gguf").is_file()
        and (model / "config.json").is_file()
    )
    if not ready:
        return False
    if voice and voice.startswith("neutts:"):
        info = NEUTTS_MAP.get(voice[7:])
        if info and info[2] == "ja" and not (model / "japanese").is_dir():
            return False
    return True


def _parse_sha256sums(path):
    """Parse Neuphonic's SHA256SUMS lines (`<hex>  <relative path>`)."""
    sums = {}
    if not path.is_file():
        return sums
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        parts = line.strip().split(maxsplit=1)
        if len(parts) == 2 and re.fullmatch(r"[0-9a-fA-F]{64}", parts[0]):
            sums[parts[1].lstrip("*").replace("\\", "/")] = parts[0].lower()
    return sums


def _safe_extract_zip(archive, target_dir):
    """Extract a zip archive into `target_dir`, refusing any path outside it."""
    dest = target_dir.resolve()
    with zipfile.ZipFile(archive) as zf:
        for member in zf.infolist():
            out = (dest / member.filename).resolve()
            if out != dest and dest not in out.parents:
                raise RuntimeError(f"Unsafe path in archive: {member.filename}")
        zf.extractall(dest)


def _fetch_verified(url, path, expected_sha, on_progress=None):
    import engines
    if expected_sha and verified(path, expected_sha):
        return
    if not expected_sha and path.is_file() and path.stat().st_size > 0:
        return
    engines._fetch(url, path, on_progress)
    if expected_sha and not verified(path, expected_sha):
        path.unlink(missing_ok=True)
        raise RuntimeError(f"Checksum mismatch for {path.name}. Check your network and retry")


def ensure_neutts(voice):
    """Install the isolated NeuTTS runtime and download weights on first use (no HF account needed)."""
    import engines
    if not neutts_supported():
        raise RuntimeError("NeuTTS requires Apple Silicon on macOS, or 64-bit Linux/Windows")
    speaker = voice[7:] if str(voice).startswith("neutts:") else ""
    if speaker not in NEUTTS_MAP:
        raise ValueError("Choose a NeuTTS voice from the voice menu")
    _, _, lang, _ = NEUTTS_MAP[speaker]

    root = store.HERE / "neutts"
    model = _neutts_model_dir(root)
    env = root / "venv"
    python = env / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    marker = root / NEUTTS_PACKAGE
    # Fast path once installed: skip re-hashing ~80 MB of weights on every reply.
    if python.exists() and neutts_installed(voice):
        return [str(python), str(pathlib.Path(__file__).with_name("neutts_synth.py")), str(model), speaker, lang]
    root.mkdir(exist_ok=True)
    model.mkdir(parents=True, exist_ok=True)
    base = _neutts_base_url()

    def progress(phase, **data):
        store.write_status("setup", dict(phase=phase, voice=voice, **data))

    with store.file_lock(root / ".setup.lock", attempts=None):
        try:
            if not python.exists() or not marker.exists():
                progress("installing")
                marker.unlink(missing_ok=True)
                uv = engines._find_uv()
                if uv:
                    engines._run([uv, "venv", "--allow-existing", "--python", "3.12", str(env)], "Creating NeuTTS runtime")
                    cmd = [uv, "pip", "install", "--python", str(python)]
                else:
                    base_py = engines._find_python()
                    if not base_py:
                        raise RuntimeError("Install uv or Python 3.10+ and retry")
                    engines._run([*base_py, "-m", "venv", str(env)], "Creating NeuTTS runtime")
                    cmd = [str(python), "-m", "pip", "install"]
                engines._run(cmd + [NEUTTS_PACKAGE], "Installing NeuTTS")
                check_env = dict(os.environ, NEUTTS_TELEMETRY="0", HF_HUB_DISABLE_TELEMETRY="1")
                proc = subprocess.run(
                    [str(python), "-c", "from neutts import NeuTTSMini"],
                    capture_output=True, text=True, timeout=120, env=check_env, **engines._quiet(),
                )
                if proc.returncode != 0:
                    detail = (proc.stderr or proc.stdout or "").strip()[-400:]
                    raise RuntimeError(f"Checking NeuTTS failed: {detail}")
                marker.touch()

            # Download core model files + license notices from the zero-account mirror.
            want_coreml = _neutts_wants_coreml() and not any(model.glob("*.mlmodelc"))
            want_ja = lang == "ja" and not (model / "japanese").is_dir()
            steps = [name for name in NEUTTS_CORE_FILES if not (model / name).is_file() or (NEUTTS_ASSETS.get(name) and not verified(model / name, NEUTTS_ASSETS[name]))]
            if want_coreml:
                steps.append(NEUTTS_COREML_ARCHIVE)
            if want_ja:
                steps.append(NEUTTS_JAPANESE_ARCHIVE)

            # Fetch SHA256SUMS first so core model files are always verified against Neuphonic's checksums.
            if "SHA256SUMS" in steps:
                steps.remove("SHA256SUMS")
                steps.insert(0, "SHA256SUMS")
            sums = _parse_sha256sums(model / "SHA256SUMS")

            total = max(1, len(steps))
            for index, name in enumerate(steps):
                def update(fraction, idx=index):
                    progress("downloading", progress=round((idx + fraction) / total, 3))

                if name == NEUTTS_COREML_ARCHIVE:
                    archive = root / name
                    try:
                        update(0)
                        _fetch_verified(base + name, archive, NEUTTS_ASSETS.get(name), update)
                        _safe_extract_zip(archive, model)
                    except Exception as exc:
                        store.log_error("Core ML acceleration files unavailable; NeuTTS will run on CPU", exc)
                    finally:
                        archive.unlink(missing_ok=True)
                    continue

                if name == NEUTTS_JAPANESE_ARCHIVE:
                    archive = root / name
                    try:
                        update(0)
                        _fetch_verified(base + name, archive, NEUTTS_ASSETS.get(name), update)
                        _safe_extract_zip(archive, model)
                    finally:
                        archive.unlink(missing_ok=True)
                    continue

                target = model / name
                expected = NEUTTS_ASSETS.get(name) or sums.get(name)
                update(0)
                _fetch_verified(base + name, target, expected, update)
                if name == "SHA256SUMS":
                    sums = _parse_sha256sums(target)

            # Re-verify core GGUF weights against SHA256SUMS if present.
            for core in ("neutts-backbone-q8_0.gguf", "neutts-decoder-q8_0.gguf"):
                digest = NEUTTS_ASSETS.get(core) or sums.get(core)
                if digest and not verified(model / core, digest):
                    (model / core).unlink(missing_ok=True)
                    raise RuntimeError(f"Checksum mismatch for {core}. Check your network and retry")

            progress("ready")
            return [str(python), str(pathlib.Path(__file__).with_name("neutts_synth.py")), str(model), speaker, lang]
        except Exception as exc:
            progress("error", message=("NeuTTS could not be set up. Check that uv (or Python 3.10+) is installed "
                                       f"and that you are online, then pick the voice again to retry. Details: {exc}")[:300])
            raise


NEUTTS_DAEMON_IDLE = 600


def _neutts_daemon_info_path():
    return store.HERE / "neutts" / ".daemon.json"


def _pid_alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def _read_neutts_daemon_info():
    path = _neutts_daemon_info_path()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def _open_daemon_socket(info, timeout=1.0):
    kind = info.get("kind")
    addr = info.get("addr")
    if kind == "unix" and hasattr(socket, "AF_UNIX") and isinstance(addr, str):
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(timeout)
        sock.connect(addr)
        return sock
    if kind == "tcp" and isinstance(addr, int):
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.settimeout(timeout)
        sock.connect(("127.0.0.1", addr))
        return sock
    raise OSError("Invalid NeuTTS daemon endpoint")


def stop_neutts_daemon():
    """Stop any running warm NeuTTS helper and clean up its metadata file."""
    path = _neutts_daemon_info_path()
    info = _read_neutts_daemon_info()
    if not info:
        path.unlink(missing_ok=True)
        return False
    stopped = False
    try:
        with _open_daemon_socket(info, timeout=0.5) as sock:
            sock.sendall((json.dumps({"token": info.get("token"), "cmd": "shutdown"}) + "\n").encode("utf-8"))
            sock.recv(64)
            stopped = True
    except OSError:
        pass
    pid = info.get("pid")
    if not stopped and _pid_alive(pid):
        try:
            os.kill(pid, signal.SIGTERM)
            stopped = True
        except OSError:
            pass
    if info.get("kind") == "unix" and isinstance(info.get("addr"), str):
        try:
            pathlib.Path(info["addr"]).unlink(missing_ok=True)
        except OSError:
            pass
    path.unlink(missing_ok=True)
    return stopped


def connect_neutts_daemon(python, script, model_dir, idle=NEUTTS_DAEMON_IDLE):
    """Return `(socket, token)` connected to a live warm NeuTTS daemon, starting it if needed."""
    import engines
    model = str(pathlib.Path(model_dir).resolve())
    try:
        mtime = pathlib.Path(script).stat().st_mtime_ns
    except OSError:
        mtime = 0

    def try_existing():
        info = _read_neutts_daemon_info()
        if not info or not _pid_alive(info.get("pid")):
            return None
        if info.get("model_dir") != model:
            return None
        if mtime and info.get("script_mtime") != mtime:
            return None
        try:
            sock = _open_daemon_socket(info, timeout=1.0)
            return sock, str(info.get("token") or "")
        except OSError:
            return None

    existing = try_existing()
    if existing:
        return existing

    root = store.HERE / "neutts"
    root.mkdir(parents=True, exist_ok=True)
    info_path = _neutts_daemon_info_path()
    with store.file_lock(root / ".daemon.lock", attempts=None):
        existing = try_existing()
        if existing:
            return existing
        stop_neutts_daemon()
        extra = dict(engines._quiet())
        if os.name == "nt":
            extra["creationflags"] = extra.get("creationflags", 0) | 0x00000008  # DETACHED_PROCESS
        else:
            extra["start_new_session"] = True
        env = dict(os.environ, NEUTTS_TELEMETRY="0", HF_HUB_DISABLE_TELEMETRY="1", HF_HUB_OFFLINE="1")
        subprocess.Popen(
            [str(python), str(script), "--serve", model, str(info_path), "--idle", str(idle)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env=env,
            **extra,
        )
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            found = try_existing()
            if found:
                return found
            time.sleep(0.05)
    raise RuntimeError("Warm NeuTTS helper did not start in time")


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
