"""Synthesize replies with edge-tts and play them with ffplay, one clip at a time."""
import asyncio
import glob
import os
import pathlib
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

import store

def find_ffplay():
    """Locate ffplay.exe dynamically so WinGet FFmpeg upgrades never break TTS."""
    found = shutil.which("ffplay")
    if found:
        return found
    local_app = os.environ.get("LOCALAPPDATA", "")
    if local_app:
        link = pathlib.Path(local_app) / "Microsoft" / "WinGet" / "Links" / "ffplay.exe"
        if link.is_file():
            return str(link)
        pattern = str(
            pathlib.Path(local_app)
            / "Microsoft"
            / "WinGet"
            / "Packages"
            / "Gyan.FFmpeg*"
            / "*"
            / "bin"
            / "ffplay.exe"
        )
        matches = sorted(glob.glob(pattern), reverse=True)
        if matches:
            return matches[0]
    return ""


def spawn_worker(prose, source="hook", background=False, generation=None, cwd="", workspaceId=""):
    """Start a detached `--worker` process that waits its turn and plays `prose`.

    Voice and speed are read when the clip plays, so changes made while a reply waits in
    the queue apply to it.
    """
    with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False, encoding="utf-8") as tf:
        tf.write(prose)

    exe = sys.executable
    pyw = pathlib.Path(exe).with_name("pythonw.exe")
    if pyw.exists():
        exe = str(pyw)
    script = pathlib.Path(__file__).resolve().with_name("speak_response.py")
    cmd = [exe, str(script), "--worker", tf.name, "--source", source]
    if background:
        cmd.append("--background")
    if generation is not None:
        cmd.extend(["--generation", str(generation)])
    if cwd:
        cmd.extend(["--cwd", cwd])
    if workspaceId:
        cmd.extend(["--workspace-id", workspaceId])

    if os.name == "nt":
        detached, new_group, no_window = 0x00000008, 0x00000200, 0x08000000
        platform_args = {"creationflags": detached | new_group | no_window}
    else:
        platform_args = {"start_new_session": True}
    try:
        subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=True,
            **platform_args,
        )
    except OSError as exc:
        store.log_error("Could not start the playback worker", exc)


def stop_previous():
    """Cancel the current clip and every queued worker from older generations."""
    killed = False
    with store.state_lock():
        generation = store.read_stop_generation() + 1
        try:
            tmp = store.STOP_GENERATION.with_suffix(".tmp")
            tmp.write_text(str(generation), encoding="utf-8")
            os.replace(tmp, store.STOP_GENERATION)
        except Exception:
            pass
        try:
            pid = int(store.PIDFILE.read_text(encoding="utf-8").strip())
        except Exception:
            pid = 0
        if pid > 0:
            try:
                if os.name == "nt":
                    subprocess.run(
                        ["taskkill", "/F", "/PID", str(pid)],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                else:
                    os.kill(pid, signal.SIGKILL)
                killed = True
            except Exception:
                pass
        # A newer worker may publish only after this lock is released. Never
        # erase its PID while cleaning up the process stopped above.
        try:
            if store.PIDFILE.exists() and store.PIDFILE.read_text(encoding="utf-8").strip() == str(pid):
                store.PIDFILE.unlink(missing_ok=True)
        except Exception:
            pass
    return killed


def playback_allowed(source, background, state, data=None):
    if source in ("test", "manual", "selection"):
        return True
    if not state.get("enabled", True):
        return False
    if source == "opencode" and not state.get("opencode_integration", True):
        return False
    if state.get("focused_workspace_only", True) and not store.is_focused_workspace(data or {}):
        return False
    if background and state.get("mute_background", True):
        return False
    return True


def rate_multiplier(rate):
    """Convert an Edge TTS rate such as -5% or +32% into a speed multiplier."""
    try:
        value = str(rate or "").strip()
        if value.endswith("%"):
            return max(0.1, 1.0 + float(value[:-1]) / 100.0)
    except Exception:
        pass
    return 1.0


def atempo_filters(tempo):
    """Build an ffmpeg atempo filter chain for an arbitrary speed ratio."""
    try:
        remaining = float(tempo)
    except Exception:
        return []
    if remaining <= 0 or abs(remaining - 1.0) < 0.005:
        return []
    filters = []
    # ffmpeg's atempo accepts 0.5..100 per stage; compose stages for extremes.
    while remaining < 0.5 - 1e-9:
        filters.append("atempo=0.5")
        remaining /= 0.5
    if abs(remaining - 1.0) >= 0.005:
        filters.append(f"atempo={remaining:.5f}")
    return filters


def audio_filter(volume, tempo, pad=0.8):
    parts = []
    if volume != 100:
        parts.append(f"volume={volume / 100:.2f}")
    parts.extend(atempo_filters(tempo))
    if pad:
        # Trailing silence keeps ffplay from cutting the last syllable when it exits.
        parts.append(f"apad=pad_dur={pad:g}")
    return ",".join(parts)


def clear_pidfile(pid):
    try:
        if store.PIDFILE.exists() and store.PIDFILE.read_text(encoding="utf-8").strip() == str(pid):
            store.PIDFILE.unlink(missing_ok=True)
    except Exception:
        pass


# Edge TTS speed varies widely (sub-second for a long reply when idle, slower than playback
# when busy or throttling), so waiting for a finished file or chunk can delay speech by tens
# of seconds. The single edge-tts stream is piped into ffplay as it arrives instead.
IDLE_TIMEOUT = 20  # seconds without audio from edge-tts before giving up


class _Clip:
    """One queued reply: decides whether it may still start or keep playing."""

    def __init__(self, source, background, generation, focus):
        self.source = source
        self.background = background
        self.generation = generation
        self.focus = focus

    def current(self):
        return self.generation == store.read_stop_generation()

    def live(self, state=None):
        """False once Stop was pressed or the current settings mute this reply."""
        if not self.current():
            return False
        return playback_allowed(self.source, self.background, state or store.load_state(), self.focus)


class _AudioBuffer:
    """Audio bytes from one edge-tts stream, replayable by each ffplay that plays them."""

    def __init__(self):
        self._data = bytearray()
        self._done = False
        self._cond = threading.Condition()

    def append(self, data):
        with self._cond:
            self._data.extend(data)
            self._cond.notify_all()

    def finish(self):
        with self._cond:
            self._done = True
            self._cond.notify_all()

    def read_from(self, position):
        """Bytes after `position`, waiting for more; b"" once the stream has ended."""
        with self._cond:
            while len(self._data) <= position and not self._done:
                self._cond.wait()
            return bytes(self._data[position:])


def _synthesize(edge_tts, clip, text, voice, rate, buffer):
    """Stream `text` from edge-tts into `buffer`. Always finishes the buffer."""

    async def stream():
        parts = edge_tts.Communicate(text, voice, rate=rate).stream().__aiter__()
        while True:
            try:
                part = await asyncio.wait_for(parts.__anext__(), timeout=IDLE_TIMEOUT)
            except StopAsyncIteration:
                return True
            if not clip.live():
                return False
            if part["type"] == "audio":
                buffer.append(part["data"])

    try:
        if asyncio.run(stream()) and clip.current():
            store.clear_error()
    except Exception as exc:
        if clip.current():
            store.log_error("Speech synthesis failed", exc)
    finally:
        buffer.finish()


def _feed(proc, buffer, timing):
    """Copy the buffer into ffplay's stdin from the start, then close it at the end."""
    position = 0
    try:
        while True:
            data = buffer.read_from(position)
            if not data:
                break
            proc.stdin.write(data)
            proc.stdin.flush()
            timing.setdefault("first_audio", time.monotonic())
            position += len(data)
    except (OSError, ValueError):
        pass  # ffplay was stopped or restarted
    finally:
        try:
            proc.stdin.close()
        except (OSError, ValueError):
            pass


def _kill(proc):
    """Stop `proc` if it is still running and reap it."""
    try:
        if proc.poll() is None:
            proc.kill()
    except Exception:
        pass
    try:
        proc.wait()
    except Exception:
        pass


def _tempo_and_volume(state, synth_rate):
    tempo = rate_multiplier(state.get("rate") or synth_rate) / rate_multiplier(synth_rate)
    return tempo, store.state_volume(state)


def _play(ffplay, clip, buffer, synth_rate):
    """Play the stream. A live speed or volume change restarts ffplay at the same position."""
    offset = 0.0
    while True:
        # Check and start under the state lock so Stop can never miss a just-started player.
        with store.state_lock():
            state = store.load_state()
            if not clip.live(state):
                return
            tempo, volume = _tempo_and_volume(state, synth_rate)
            command = [ffplay, "-nodisp", "-autoexit", "-loglevel", "quiet", "-af", audio_filter(volume, tempo)]
            if offset > 0.01:
                command.extend(["-ss", f"{offset:.2f}"])
            command.extend(["-i", "pipe:0"])
            try:
                proc = subprocess.Popen(
                    command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
                )
            except OSError as exc:
                store.log_error("Could not start ffplay", exc)
                return
            try:
                store.PIDFILE.write_text(str(proc.pid), encoding="utf-8")
            except OSError:
                _kill(proc)
                return
        timing = {}
        threading.Thread(target=_feed, args=(proc, buffer, timing), daemon=True).start()
        try:
            while True:
                if proc.poll() is not None:
                    return
                state = store.load_state()
                if not clip.live(state):
                    return
                next_tempo, next_volume = _tempo_and_volume(state, synth_rate)
                if abs(next_tempo - tempo) >= 0.005 or next_volume != volume:
                    started = timing.get("first_audio")
                    if started is not None:
                        offset += max(0.0, time.monotonic() - started) * tempo
                    break
                time.sleep(0.06)
        finally:
            _kill(proc)
            clear_pidfile(proc.pid)


def _read_and_delete(textfile):
    try:
        return pathlib.Path(textfile).read_text(encoding="utf-8")
    except OSError:
        return ""
    finally:
        try:
            os.unlink(textfile)
        except OSError:
            pass


def worker_mode(textfile, source="hook", background=False, generation=None, cwd="", workspaceId=""):
    """Wait for the playback queue, then stream the reply from edge-tts into ffplay."""
    prose = _read_and_delete(textfile).strip()
    if not prose:
        return
    ffplay = find_ffplay()
    if not ffplay:
        store.log_error("ffplay was not found; install FFmpeg and put ffplay on PATH")
        return
    import edge_tts

    if generation is None:
        generation = store.read_stop_generation()
    clip = _Clip(source, background, generation, {"cwd": cwd, "workspaceId": workspaceId})
    with store.playback_lock():
        # Checked again after waiting, so cancelled or muted replies never leave the queue.
        with store.state_lock():
            state = store.load_state()
            if not clip.live(state):
                return
            voice = state.get("voice") or store.DEFAULT_VOICE
            voice = store.VOICE_ALIASES.get(voice, voice)
            rate = state.get("rate") or store.DEFAULT_RATE
        buffer = _AudioBuffer()
        threading.Thread(target=_synthesize, args=(edge_tts, clip, prose, voice, rate, buffer), daemon=True).start()
        _play(ffplay, clip, buffer, rate)
