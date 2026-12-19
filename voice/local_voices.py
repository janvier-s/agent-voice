"""Offline system voices and the isolated Kokoro runtime."""
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile

import store

VOICES = ("af_heart", "af_bella", "af_nicole", "am_michael", "am_fenrir", "bf_emma", "bm_george")
ASSETS = {
    "kokoro-v1.0.int8.onnx": "6e742170d309016e5891a994e1ce1559c702a2ccd0075e67ef7157974f6406cb",
    "voices-v1.0.bin": "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d",
}
BASE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"
PACKAGE = "kokoro-onnx==0.4.9"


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
                engines._run(cmd + [PACKAGE], "Installing Kokoro")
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
            progress("ready")
            return [str(python), str(pathlib.Path(__file__).with_name("kokoro_synth.py")), str(root), voice[7:]]
        except Exception as exc:
            progress("error", message=f"Kokoro setup failed. Check uv and network access, then retry. {exc}"[:300])
            raise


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
    result = [dict(id="kokoro:" + key, label=key[3:].title(), lang="en-US" if key[0] == "a" else "en-GB",
                   engine="kokoro") for key in VOICES]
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
