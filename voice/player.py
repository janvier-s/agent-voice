"""Play replies with ffplay, one clip at a time, from Piper or Edge TTS (see engines.py)."""
import glob
import hashlib
import os
import re
import pathlib
import queue
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

import engines
import playqueue
import store
import timing
import workspace_voices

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


def _seek_path(pid):
    return store.HERE / f".voice-seek-{pid}"


def jump(pid, sentence):
    status = store.read_status("playback")
    if (pid <= 0 or status.get("pid") != pid or status.get("phase") != "playing"
            or sentence < 1 or sentence > (status.get("sentences") or 0)):
        return False
    if os.name != "nt":
        try:
            os.kill(pid, 0)
        except OSError:
            return False
    path = _seek_path(pid)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    tmp.write_text(str(sentence), encoding="ascii")
    os.replace(tmp, path)
    return True


def seek(delta):
    status = store.read_status("playback")
    return jump(status.get("pid", 0), max(1, status.get("sentence", 1) + delta))


def _take_seek():
    path = _seek_path(os.getpid())
    claimed = path.with_name(path.name + ".reading")
    try:
        os.replace(path, claimed)
        target = int(claimed.read_text(encoding="ascii"))
        claimed.unlink()
        return target if target > 0 else None
    except (OSError, ValueError):
        return None


def text_digest(text):
    """Short fingerprint of spoken text (whitespace-insensitive); never the text itself."""
    return hashlib.sha256(" ".join(str(text or "").split()).encode("utf-8")).hexdigest()[:16]


def pause():
    """Pause what is playing, keeping its exact position. True if something was playing."""
    status = store.read_status("playback")
    if status.get("phase") not in ("loading", "playing") or not status.get("pid"):
        return False
    store.set_paused(status["pid"])
    return True


def resume():
    """Resume paused playback. True if something was paused."""
    if store.paused_pid() is None:
        return False
    store.set_paused(None)
    return True


def spawn_worker(prose, source="hook", background=False, generation=None, cwd="", workspaceId="", entry="", label="", start=1,
                 queue_id="", workspace="", agent=""):
    """Start a detached `--worker` process that waits its turn and plays `prose`.

    Voice and speed are read when the clip plays, so changes made while a reply waits in
    the queue apply to it.
    """
    # No pause change here: clearing the pause flag would resume an older paused read. Every
    # caller stops the previous read first (stop_previous also clears the pause).
    private = not store.load_state().get("record_history", True)
    if not private:
        with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False, encoding="utf-8") as tf:
            tf.write(prose)

    exe = sys.executable
    pyw = pathlib.Path(exe).with_name("pythonw.exe")
    if pyw.exists():
        exe = str(pyw)
    script = pathlib.Path(__file__).resolve().with_name("speak_response.py")
    cmd = [exe, str(script), "--worker", "-" if private else tf.name, "--source", source]
    if background:
        cmd.append("--background")
    if generation is not None:
        cmd.extend(["--generation", str(generation)])
    if cwd:
        cmd.extend(["--cwd", cwd])
    if workspaceId:
        cmd.extend(["--workspace-id", workspaceId])
    if entry:
        cmd.extend(["--entry", entry])
    if label:
        cmd.append(f"--label={label}")
    if start and start > 1:
        cmd.append(f"--start={int(start)}")
    if queue_id:
        cmd.append(f"--queue-id={queue_id}")
    if workspace:
        cmd.append(f"--workspace-name={workspace}")
    if agent:
        cmd.append(f"--agent={agent}")

    if os.name == "nt":
        detached, new_group, no_window = 0x00000008, 0x00000200, 0x08000000
        platform_args = {"creationflags": detached | new_group | no_window}
    else:
        platform_args = {"start_new_session": True}
    try:
        child = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE if private else subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=True,
            **platform_args,
        )
        if private:
            with child.stdin:
                child.stdin.write(prose.encode("utf-8"))
    except OSError as exc:
        store.log_error("Could not start the playback worker", exc)


def clear_pidfile(pid):
    try:
        if store.PIDFILE.exists() and store.PIDFILE.read_text(encoding="utf-8").strip() == str(pid):
            store.PIDFILE.unlink(missing_ok=True)
    except Exception:
        pass


def stop_previous(reason="stop", strict=False):
    """Cancel the current clip and every queued worker from older generations."""
    killed = False
    store.set_paused(None)
    with store.state_lock():
        generation = store.read_stop_generation() + 1
        try:
            tmp = store.STOP_GENERATION.with_suffix(".tmp")
            tmp.write_text(str(generation), encoding="utf-8")
            os.replace(tmp, store.STOP_GENERATION)
        except Exception:
            if strict:
                raise
        try:
            pid = int(store.PIDFILE.read_text(encoding="utf-8").strip())
        except Exception:
            pid = 0
        if pid > 0:
            try:
                if os.name == "nt":
                    subprocess.run(
                        ["taskkill", "/F", "/PID", str(pid)], check=strict,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                else:
                    os.kill(pid, signal.SIGKILL)
                killed = True
            except ProcessLookupError:
                pass
            except Exception:
                if strict:
                    raise
        # A newer worker may publish only after this lock is released. Never
        # erase its PID while cleaning up the process stopped above.
        clear_pidfile(pid)
    cleared = playqueue.clear(everything=True)
    store.log_event(f"stop ({reason}): {'killed the player' if killed else 'nothing was playing'}"
                    + (f", {cleared} queued cleared" if cleared else ""))
    return killed


def skip(reason="skip"):
    """End the read that is playing (or paused) and let the next queued reply start. The queue
    and the stop generation stay as they are. True if something was playing."""
    current = playqueue.playing()
    status = store.read_status("playback")
    pid = ((current or {}).get("pid") or (status.get("pid") if status.get("phase") in ("loading", "playing") else None)
           or store.paused_pid())
    if not pid:
        return False
    store.set_skipped(pid)
    if store.paused_pid() == pid:
        store.set_paused(None)
    try:
        player_pid = int(store.PIDFILE.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        player_pid = 0
    if player_pid > 0 and os.name != "nt":
        try:
            os.kill(player_pid, signal.SIGKILL)
        except OSError:
            pass
    clear_pidfile(player_pid)
    store.log_event(f"skip ({reason}): ended the current read")
    return True


def set_quiet(mode):
    """Quiet mode for calls: "30" or "60" (minutes), "on" (until turned off) or "off". Starting it
    ends the current read at once and holds the waiting replies. Returns what to tell the user."""
    if mode == "off":
        store.update_state({"quiet_until": 0})
        store.log_event("quiet mode off")
        return "Quiet mode is off."
    until = store.QUIET_ALWAYS if mode == "on" else int((time.time() + int(mode) * 60) * 1000)
    store.update_state({"quiet_until": until})
    playqueue.hush()
    skip("quiet mode")
    if until == store.QUIET_ALWAYS:
        return "Quiet until you turn it off."
    return f"Quiet until {time.strftime('%H:%M', time.localtime(until / 1000))}."


def hidden_pause(state):
    """True while automatic reading is paused because the AgentVoice panel is not showing.

    The worker writes panel_hidden from the panel's heartbeat; read_when_hidden (Keep reading
    when the sidebar is collapsed) overrides it. The saved enabled setting is never changed."""
    return bool(state.get("panel_hidden", False)) and not state.get("read_when_hidden", False)


HIDDEN_REASON = "auto-read paused while the AgentVoice panel is hidden"


def playback_allowed(source, background, state, data=None):
    if source in ("test", "manual", "selection", "text"):
        return True
    if not state.get("enabled", True):
        return False
    if source == "opencode" and not state.get("opencode_integration", False):
        return False
    if state.get("focused_workspace_only", True) and not store.is_focused_workspace(data or {}):
        return False
    if background and state.get("mute_background", True):
        return False
    return True


rate_multiplier = engines.rate_multiplier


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


PARKED_SECONDS = 0.5  # how often a reply waiting for the panel or the user looks again
BLOCK_SECONDS = 0.1  # PCM is written, and settings rechecked, in blocks this long
LEAD_SECONDS = 0.5  # audio written ahead of playback; also how soon a live change is heard
TAIL_SECONDS = 0.4  # silence after the last sentence so ffplay never cuts the final syllable


class _Clip:
    """One queued reply: decides whether it may still start or keep playing."""

    def __init__(self, source, background, generation, focus):
        self.source = source
        self.background = background
        self.generation = generation
        self.focus = focus
        self.resume_at = 0  # the sentence to go on with after the hidden panel interrupted the read

    def current(self):
        """False once Stop was pressed, or this worker was skipped or replaced by a manual read."""
        return self.generation == store.read_stop_generation() and store.skipped_pid() != os.getpid()

    def live(self, state=None):
        """False once Stop was pressed or the current settings mute this reply."""
        if not self.current():
            return False
        return playback_allowed(self.source, self.background, state or store.load_state(), self.focus)


POLL_SECONDS = 0.02  # how often a write waiting on the lead, or a paused read, looks at the pause flag
HISTORY_SECONDS = 3.0  # audio kept after writing it: always more than ffplay can still hold unplayed
CLOCK_GRACE_SECONDS = 1.5  # an ffplay that reports no clock this long after the first write: use wall time
CLOCK_STALE_SECONDS = 0.1  # never extrapolate ffplay's clock further than this past its last report
# ffplay's status line ("  12.34 M-A: ..."): the first number is the audio clock, i.e. what is heard.
_CLOCK = re.compile(rb"^\s*(-?\d+(?:\.\d+)?)\s+M-A:")


def _pause_requested():
    return store.paused_pid() == os.getpid()


class _Output:
    """ffplay playing raw PCM from stdin, one process for the whole reply except across pauses.

    PCM is written at real-time pace, a little ahead of playback, and silence fills any wait
    for the next sentence, so ffplay never runs dry. A player that runs dry mid-stream is what
    made words go missing or the audio go silent.

    What is heard comes from ffplay's own audio clock (its -stats line), not from when PCM was
    written: ffplay takes ~0.2-0.3 s to start, so wall time alone runs ahead of the listener.

    Pause is instant: `suspend` kills ffplay, dropping everything it had queued, and keeps the
    unheard PCM (from a short history of what was written). `resume` starts a new ffplay and
    writes that PCM first, so playback goes on from the exact sample that was last heard and
    `ahead()` stays consistent for position tracking across the restart. No ffplay exists while
    paused, so none can be left behind stopped.
    """

    def __init__(self, ffplay, sample_rate, clip=None):
        self.ffplay = ffplay
        self.sample_rate = sample_rate
        self.clip = clip
        self._history = bytearray()  # the last HISTORY_SECONDS of PCM written to ffplay
        self._held = None  # while suspended: the unheard PCM to play first on resume
        self._spawn()

    def _spawn(self):
        self.proc = subprocess.Popen(
            [
                self.ffplay, "-nodisp", "-autoexit", "-loglevel", "quiet", "-stats",
                # Start playing as soon as data arrives: raw PCM needs no probing.
                "-fflags", "nobuffer", "-probesize", "32", "-analyzeduration", "0",
                "-f", "s16le", "-ar", str(self.sample_rate), "-ch_layout", "mono", "-i", "pipe:0",
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        self._started = None  # monotonic time of the first write to this ffplay
        self._written = 0.0  # seconds of audio written to this ffplay
        self._clock = None  # (ffplay audio clock, monotonic time it was read)
        threading.Thread(target=self._read_clock, args=(self.proc,), daemon=True).start()

    def _read_clock(self, proc):
        """Follow ffplay's status line (stderr must be drained anyway, or ffplay blocks)."""
        stream = proc.stderr
        rest = b""
        try:
            while True:
                chunk = os.read(stream.fileno(), 4096)
                if not chunk:
                    break
                lines = re.split(rb"[\r\n]", rest + chunk)
                rest = lines.pop()[-256:]
                for line in reversed(lines):
                    found = _CLOCK.match(line)
                    if found:
                        if proc is self.proc:
                            self._clock = (float(found.group(1)), time.monotonic())
                        break
        except (OSError, ValueError):
            pass
        finally:
            try:
                stream.close()
            except OSError:
                pass

    @property
    def suspended(self):
        return self._held is not None

    def heard(self):
        """Seconds of this ffplay's audio heard so far."""
        if self._started is None:
            return 0.0
        now = time.monotonic()
        clock = self._clock
        if clock is None:
            # Not started yet, or an ffplay that prints no clock: fall back to wall time.
            elapsed = now - self._started
            return elapsed if elapsed > CLOCK_GRACE_SECONDS else 0.0
        position, at = clock
        return min(self._written, max(0.0, position + min(now - at, CLOCK_STALE_SECONDS)))

    def ahead(self):
        """Seconds written but not heard yet (held, while suspended)."""
        if self._held is not None:
            return len(self._held) / 2 / self.sample_rate
        if self._started is None:
            return 0.0
        return self._written - self.heard()

    def write(self, pcm, filler=False):
        """Write PCM, waiting while more than LEAD_SECONDS is already queued. A pause request
        seen meanwhile suspends at once and the PCM is held for the resume (`filler` silence
        is dropped instead). Raises OSError or ValueError once ffplay is gone (stopped)."""
        if self._held is not None and not _pause_requested():
            # Suspended but no longer paused (resumed with nothing held, or after a seek):
            # start ffplay now, with its first audio, never idle (see `resume`).
            if filler and not self._held:
                time.sleep(len(pcm) / 2 / self.sample_rate)
                return
            held = bytes(self._held)
            if not self._restart():
                if not filler:
                    self._held += pcm
                return
            pcm = held + pcm
        while self._held is None:
            if _pause_requested():
                self.suspend()
                break
            if self._started is not None and self.ahead() > LEAD_SECONDS:
                time.sleep(POLL_SECONDS)
                continue
            if self._started is None:
                self._started = time.monotonic()
            self.proc.stdin.write(pcm)
            self.proc.stdin.flush()
            self._written += len(pcm) / 2 / self.sample_rate
            self._history += pcm
            excess = len(self._history) - int(HISTORY_SECONDS * self.sample_rate) * 2
            if excess > 0:
                del self._history[:excess]
            return
        if filler:
            return
        self._held += pcm

    def silence(self, seconds):
        """Keep ffplay fed for `seconds`; while suspended, just wait that long."""
        if self._held is not None:
            time.sleep(seconds)
            return
        self.write(b"\0\0" * int(seconds * self.sample_rate), filler=True)

    def close(self):
        """No more audio: ffplay exits (-autoexit) once it has played what it holds."""
        if self._held is None:
            self.proc.stdin.close()

    def suspend(self):
        """Silence playback now: kill ffplay and keep the PCM it had not played yet."""
        if self._held is not None:
            return
        unheard = min(len(self._history), int(round(max(0.0, self.ahead()) * self.sample_rate)) * 2)
        _kill(self.proc)
        try:
            self.proc.stdin.close()
        except (OSError, ValueError):
            pass
        clear_pidfile(self.proc.pid)
        self._held = bytearray(self._history[len(self._history) - unheard:]) if unheard else bytearray()
        self._history.clear()

    def discard(self):
        """Drop held PCM (a seek while paused: resume at the new sentence, not the old one)."""
        if self._held is not None:
            self._held.clear()

    def _restart(self, clip=None):
        """Start a new ffplay (the caller writes to it at once). False if the read was
        stopped meanwhile: checked under the state lock, so Stop never misses a player."""
        clip = clip or self.clip
        with store.state_lock():
            if clip is not None and not clip.live():
                return False
            self._spawn()
            self._held = None
            try:
                store.PIDFILE.write_text(str(self.proc.pid), encoding="utf-8")
            except OSError:
                pass
        return True

    def resume(self, clip=None):
        """Go on after a pause: a new ffplay gets the held PCM at once. False (still
        suspended) if the read was stopped meanwhile.

        ffplay is started only together with its first audio, never ahead of it: one that
        idles before its first data plays the next ~idle-time of audio at once (measured: 3 s
        of PCM ends 2 s early after a 2 s idle), so a warm standby would swallow the start of
        the resumed audio. With nothing held, the next write starts it."""
        if self._held is None:
            return True
        clip = clip or self.clip
        if not self._held:
            return clip is None or clip.live()
        held = bytes(self._held)
        if not self._restart(clip):
            return False
        self.write(held)
        return True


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
    return round(tempo, 3), store.state_volume(state)


def chime(sample_rate, level=0.1):
    """A soft rising two-note chime as 16-bit mono PCM, made here (no asset files)."""
    import math
    from array import array

    samples = array("h")
    for freq, seconds in ((660.0, 0.09), (880.0, 0.14)):
        count = int(seconds * sample_rate)
        for i in range(count):
            t = i / sample_rate
            envelope = min(1.0, t / 0.006) * math.exp(-5.0 * t / seconds)
            samples.append(int(32767 * level * envelope * math.sin(2 * math.pi * freq * t)))
        samples.extend([0] * int(0.025 * sample_rate))
    samples.extend([0] * int(0.1 * sample_rate))
    if sys.byteorder != "little":
        samples.byteswap()
    return samples.tobytes()


def speakable_workspace(name):
    """A workspace name as it is said: no path, dashes and underscores as spaces ("02 scratch")."""
    name = re.split(r"[\\/]", str(name or "").strip().rstrip("/\\"))[-1]
    return " ".join(re.sub(r"[-_]+", " ", name).split())


def _agent_name(agent):
    names = {"claude": "Claude", "codex": "Codex", "opencode": "OpenCode", "antigravity": "Antigravity", "gemini": "Gemini"}
    agent = str(agent or "").strip()
    return names.get(agent.lower(), agent[:1].upper() + agent[1:])


INTRO_AFTER = 120  # seconds since the last read from the same workspace before it is named again
AUTOMATIC = store.AUTOMATIC


def intro_text(state, source, workspace, workspace_key, agent, focus, now=None):
    """The short intro naming where a reply comes from, or "" when none is needed: the setting is
    off, the read was asked for, the workspace is unknown or focused, or the last read came from
    the same workspace less than two minutes ago."""
    if not state.get("announce_workspace", True) or source not in AUTOMATIC:
        return ""
    name = speakable_workspace(workspace)
    if not name or store.is_focused_workspace(focus):
        return ""
    last = state.get("last_read") or {}
    now = time.time() if now is None else now
    if last.get("workspace") == workspace_key and now - float(last.get("time") or 0) <= INTRO_AFTER:
        return ""
    agent = _agent_name(agent)
    return f"From {name}, {agent}." if agent else f"From {name}."


def _intro_audio(text, voice, rate, clip, ffmpeg):
    """PCM of the intro in the reading voice (with the chime before it), or None."""
    try:
        speech = engines.start(text, voice, rate, clip, ffmpeg)
        parts = []
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            try:
                chunk = speech.get(timeout=0.2)
            except queue.Empty:
                continue
            if chunk is None:
                break
            parts.append(chunk)
        if not parts or not speech.sample_rate:
            return None
        return speech.sample_rate, chime(speech.sample_rate) + b"".join(parts)
    except Exception as exc:
        store.log_error("Could not make the workspace intro", exc)
        return None


def _end_reason(clip):
    if not clip.current():
        return "stopped (Stop pressed or replaced by a newer read)"
    return "muted by the current settings"


def _render(ffmpeg, pcm, sample_rate, tempo, volume):
    """Apply speed and volume to PCM with ffmpeg. Unchanged PCM if nothing applies, or if
    ffmpeg fails: playing every word matters more than the setting."""
    filters = []
    if volume != 100:
        filters.append(f"volume={volume / 100:.2f}")
    filters.extend(atempo_filters(tempo))
    if not filters or not pcm:
        return pcm
    if not ffmpeg:
        store.log_error("ffmpeg was not found, so speed and volume changes are not applied")
        return pcm
    raw = ["-f", "s16le", "-ar", str(sample_rate), "-ac", "1"]
    try:
        proc = subprocess.run(
            [ffmpeg, "-hide_banner", "-loglevel", "error", *raw, "-i", "pipe:0", "-af", ",".join(filters), *raw, "pipe:1"],
            input=pcm,
            capture_output=True,
            timeout=60,
            **engines._quiet(),
        )
    except (OSError, subprocess.SubprocessError) as exc:
        store.log_error("ffmpeg could not apply speed or volume", exc)
        return pcm
    if proc.returncode != 0 or not proc.stdout:
        store.log_error(f"ffmpeg could not apply speed or volume: {proc.stderr.decode('utf-8', 'replace')[-300:]}")
        return pcm
    return proc.stdout


def _hold_while_paused(out, clip, on_pause):
    """While this worker is paused, hold playback: ffplay is killed at once (see
    `_Output.suspend`) and restarted with the unheard audio on resume. Returns an end reason
    if playback was stopped meanwhile, a sentence number for a seek, else None (resumed, or
    never paused)."""
    paused = False
    since = time.monotonic()
    while store.paused_pid() == os.getpid():
        move = _take_seek()
        if move:
            out.discard()
            return move
        if not paused:
            out.suspend()
            paused = True
            since = time.monotonic()
            if on_pause:
                on_pause(True)
        if not clip.live():
            return _end_reason(clip)
        if time.monotonic() - since >= playqueue.PAUSE_GRACE and playqueue.ready(hidden_pause(store.load_state())):
            store.set_paused(None)
            return "shelved: paused while other replies waited (Read again resumes it from History)"
        out.silence(POLL_SECONDS)  # suspended: just waits
    if not clip.live():
        # The pause ended because this read was stopped or replaced, not resumed: never
        # publish it as playing again, so the panel shows the new read.
        return _end_reason(clip)
    if not out.resume(clip):  # no-op unless suspended (also by a write that saw the pause first)
        return _end_reason(clip)
    if paused and on_pause:
        on_pause(False)
    return None


WORD_INTERVAL = 0.12  # at most this often a new word index is published
POSITION_INTERVAL = 0.25  # at most this often the heard position alone is published


def _clock_ms():
    return int(time.time() * 1000)


def _stamp(view, heard_seconds, tempo, earlier, length, speech):
    """Put the heard position into a status view: positionMs within the sentence (never
    backwards), the whole read so far, and the total once every sentence has been made."""
    position = int(round(min(max(0.0, heard_seconds), length) * 1000))
    view["positionMs"] = max(position, view.get("positionMs", 0))
    view["sentenceMs"] = int(round(length * 1000))
    view["tempo"] = round(float(tempo), 3)
    view["elapsedMs"] = int(round(earlier * 1000)) + view["positionMs"]
    view["measuredAt"] = _clock_ms()
    if speech.finished and not view.get("estimated"):
        view["durationMs"] = int(round(speech.seconds * 1000))
    else:
        view.pop("durationMs", None)


def _heard_seconds(position, sent, tempo, ahead, rate):
    """Seconds into the sentence's original audio that the listener hears right now: bytes of
    the sentence handed to ffplay, minus what ffplay still has queued, mapped back through the
    speed change (atempo output is input / tempo long)."""
    audible = position + (sent - max(0.0, ahead) * rate * 2) * tempo
    return max(0.0, audible / 2 / rate)


def _speak_sentence(out, ffmpeg, clip, pcm, synth_rate, on_pause=None, on_position=None):
    """Play one sentence. A speed or volume change re-renders the rest of it from the exact
    sample reached, so nothing is skipped or repeated. Returns an end reason, or None."""
    rate = out.sample_rate
    block = int(BLOCK_SECONDS * rate) * 2
    position = 0  # bytes of `pcm` already written
    while position < len(pcm):
        state = store.load_state()
        if not clip.live(state):
            return _end_reason(clip)
        tempo, volume = _tempo_and_volume(state, synth_rate)
        rendered = _render(ffmpeg, pcm[position:], rate, tempo, volume)
        if not rendered:
            return None
        sent = 0
        change = None
        while sent < len(rendered):
            move = _take_seek()
            if move:
                return move
            out.write(rendered[sent:sent + block])
            sent = min(len(rendered), sent + block)
            if on_position:
                on_position(position, sent, tempo, out.ahead())
            reason = _hold_while_paused(out, clip, on_pause)
            if reason:
                return reason
            state = store.load_state()
            if not clip.live(state):
                return _end_reason(clip)
            if _tempo_and_volume(state, synth_rate) != (tempo, volume):
                change = _tempo_and_volume(state, synth_rate)
                break
        if change is None:
            return None
        # atempo output is input / tempo long, so `sent` output bytes cover sent * tempo input.
        used = min(len(pcm) - position, int(sent * tempo) // 2 * 2)
        position += used
        store.log_event(
            f"live change at {position / 2 / rate:.1f}s of a sentence: speed x{tempo:.2f} -> x{change[0]:.2f}, "
            f"volume {volume} -> {change[1]}"
        )
    return None


BUFFER_MARGIN = 1.15  # synthesis speed varies; buffer a little more than the estimate


def _needs_buffer(speech, played, ahead):
    """True while starting (or continuing) now would run out of audio before synthesis ends.

    When the engine is slower than real time (Edge when Microsoft throttles), playing each
    sentence as soon as it arrives leaves a gap after every one. Waiting until enough audio is
    buffered gives one wait up front instead, then continuous speech. `played` is seconds of
    audio already handed to the player; `ahead` is what the player has queued.
    """
    if speech.finished or not speech.count:
        return False
    elapsed = speech.elapsed()
    if elapsed <= 0:
        return False
    speed = speech.seconds / elapsed  # seconds of audio made per second
    if speech.expected <= speech.count:
        return False  # the estimate says this was the last sentence: nothing to wait for
    total = speech.seconds * speech.expected / speech.count
    remaining = max(0.0, total - speech.seconds)
    if speed >= 1.0 or not remaining:
        return False
    buffered = speech.seconds - played + ahead
    return buffered < BUFFER_MARGIN * remaining / speed - remaining


def _progress(speech, sentence):
    """Sentence `sentence` of the total: exact once synthesis has finished, estimated before."""
    if speech.lines and not speech.engine.startswith("Edge"):
        return {"sentence": sentence, "sentences": len(speech.lines), "estimated": False}
    if speech.finished:
        return {"sentence": sentence, "sentences": speech.count, "estimated": False}
    return {"sentence": sentence, "sentences": max(speech.expected, speech.count, len(speech.lines), sentence), "estimated": True}


def _wait_for_exit(out, clip, on_pause=None):
    """Wait while ffplay plays the end of the read. A pause still holds it (ffplay restarts
    with the unheard rest on resume); a seek returns the sentence number to go on from."""
    while True:
        move = _take_seek()
        if move:
            out.suspend()  # its input is closed: the next write starts a new ffplay
            out.discard()
            return move
        if _pause_requested():
            reason = _hold_while_paused(out, clip, on_pause)
            if reason:
                return reason
            if out.suspended:
                return "finished"  # nothing was left unheard: no new ffplay needed
            out.close()  # the new ffplay has the rest: let it end too
            continue
        code = out.proc.poll()
        if code is not None:
            return "finished" if code == 0 else f"ffplay exited with code {code}"
        if not clip.live():
            return _end_reason(clip)
        time.sleep(POLL_SECONDS)


def _play(ffplay, ffmpeg, clip, speech, synth_rate, status=None, start=1, intro=None):
    """Play `speech` sentence by sentence through one ffplay. Returns why playback ended."""
    out = None
    cache = []
    exhausted = False
    played = max(0, int(start or 1) - 1)  # starting sentence, zero based; clamped once the count is known
    played_seconds = -1.0 if played else 0.0
    hidden = False  # set when the panel was hidden mid-read: stop after the current sentence
    shown = None  # (progress, word starts, seconds) of the sentence on screen
    sought = False
    paused_changed = None

    def finish():
        out.silence(TAIL_SECONDS)
        out.close()
        return _wait_for_exit(out, clip, paused_changed)

    try:
        while True:
            try:
                move = _take_seek()
                if move:
                    played = move - 1
                    played_seconds = -1
                    sought = True
                while not exhausted and played >= len(cache):
                    chunk = speech.get(timeout=BLOCK_SECONDS)
                    if chunk is None:
                        exhausted = True
                        break
                    cache.append(chunk)
                if played >= len(cache) and out is None and cache and played == max(0, int(start or 1) - 1):
                    played = len(cache) - 1  # a start past the end begins at the last sentence
                if played >= len(cache):
                    if out is None:
                        return "no audio to play"
                    ended = finish()
                    if isinstance(ended, int):
                        played, played_seconds, sought = ended - 1, -1, True
                        continue
                    return HIDDEN_REASON if hidden and ended == "finished" else ended
                pcm = cache[played]
            except queue.Empty:
                if not clip.live():
                    return _end_reason(clip)
                if out is not None:
                    out.silence(BLOCK_SECONDS)  # the next sentence is not ready: keep ffplay fed
                continue
            if played_seconds < 0:
                played_seconds = sum(map(len, cache[:played])) / 2 / speech.sample_rate
            # A slow engine: wait here (silently) until the rest can play without gaps.
            while _needs_buffer(speech, played_seconds, out.ahead() if out else 0.0):
                if not clip.live():
                    return _end_reason(clip)
                if out is not None:
                    out.silence(BLOCK_SECONDS)
                else:
                    time.sleep(BLOCK_SECONDS)
            if out is None:
                # Start under the state lock so Stop can never miss a just-started player.
                with store.state_lock():
                    if not clip.live():
                        return _end_reason(clip)
                    try:
                        out = _Output(ffplay, speech.sample_rate, clip)
                    except OSError as exc:
                        store.log_error("Could not start ffplay", exc)
                        return "ffplay could not start"
                    try:
                        store.PIDFILE.write_text(str(out.proc.pid), encoding="utf-8")
                    except OSError:
                        return "could not write the player PID file"
            progress = _progress(speech, played + 1)
            # Word timing only from the engine's own boundaries, and only with a visible
            # transcript. Without it `wordIndex` stays absent and the panel cues the sentence.
            starts = None
            if status and status.get("preview") and played < len(speech.lines) and played < len(speech.timings):
                starts = speech.timings[played]
                if starts is not None and len(starts) != len(speech.lines[played].split()):
                    starts = None
            if starts:
                progress["wordIndex"] = 0
            rate = speech.sample_rate
            length = len(pcm) / 2 / rate
            earlier = played_seconds
            speed = _tempo_and_volume(store.load_state(), synth_rate)[0]
            _stamp(progress, 0.0, speed, earlier, length, speech)
            heard_at = {"position": 0, "sent": 0, "tempo": speed}  # last PCM written, for pausing

            def report(paused=False, view=progress):
                if status is not None:
                    info = dict(status, phase="playing", paused=paused, **view)
                    if status.get("preview") and speech.lines:
                        info["lines"] = speech.lines.copy()
                    store.write_status("playback", info)

            # The previous sentence is still audible while this one is written ahead: keep
            # showing it, with its own word timing, until this sentence's audio is heard.
            lead = out.ahead()
            previous = shown if isinstance(lead, (int, float)) and lead > BLOCK_SECONDS and not sought else None
            pending = [previous is not None]
            last_update = time.monotonic()  # last word index published
            last_report = last_update  # last status published

            def position_changed(position, sent, tempo, ahead):
                nonlocal last_update, last_report
                if not isinstance(ahead, (int, float)):
                    return
                heard_at.update(position=position, sent=sent, tempo=tempo)
                heard = position + (sent - max(0.0, ahead) * rate * 2) * tempo  # bytes into this sentence
                now = time.monotonic()
                if pending[0]:
                    if heard < 0:
                        before, before_starts, before_length, before_earlier = previous
                        at = before_length + heard / 2 / rate
                        word = timing.word_at(before_starts, at)
                        word_due = word is not None and word > before.get("wordIndex", 0) and now - last_update >= WORD_INTERVAL
                        if word_due:
                            before["wordIndex"] = word
                            last_update = now
                        if word_due or now - last_report >= POSITION_INTERVAL:
                            _stamp(before, at, tempo, before_earlier, before_length, speech)
                            last_report = now
                            report(view=before)
                        return
                    pending[0] = False
                    last_update = last_report = now
                    _stamp(progress, heard / 2 / rate, tempo, earlier, length, speech)
                    report()
                    return
                word = timing.word_at(starts, _heard_seconds(position, sent, tempo, ahead, rate))
                word_due = word is not None and word > progress["wordIndex"] and now - last_update >= WORD_INTERVAL
                if word_due:
                    progress["wordIndex"] = word
                    last_update = now
                if word_due or now - last_report >= POSITION_INTERVAL:
                    _stamp(progress, _heard_seconds(position, sent, tempo, ahead, rate), tempo, earlier, length, speech)
                    last_report = now
                    report()

            def paused_changed(paused):
                # Pausing silences at once and keeps what was not heard, so the position
                # freezes at what the listener actually heard (ffplay's clock).
                ahead = out.ahead()
                ahead = ahead if isinstance(ahead, (int, float)) else 0.0
                heard = heard_at["position"] + (heard_at["sent"] - max(0.0, ahead) * rate * 2) * heard_at["tempo"]
                if pending[0] and heard < 0:
                    # Paused while the previous sentence's end was still playing: keep it shown.
                    before, _starts, before_length, before_earlier = previous
                    _stamp(before, before_length + heard / 2 / rate, heard_at["tempo"], before_earlier, before_length, speech)
                    report(paused, view=before)
                    return
                pending[0] = False
                _stamp(progress, _heard_seconds(heard_at["position"], heard_at["sent"], heard_at["tempo"], ahead, rate),
                       heard_at["tempo"], earlier, length, speech)
                report(paused)

            if not pending[0] or store.paused_pid() == os.getpid():
                pending[0] = False
                report(store.paused_pid() == os.getpid())
            sought = False
            reason = None
            if intro is not None:
                # The intro plays before the first sentence; it is not a transcript line and
                # shifts no sentence numbers or word timing (its audio is simply heard first).
                intro_rate, intro_pcm = intro
                intro = None
                if intro_rate == rate:
                    reason = _speak_sentence(out, ffmpeg, clip, intro_pcm, synth_rate, paused_changed)
            if not reason:
                reason = _hold_while_paused(out, clip, paused_changed)
            if not reason:
                reason = _speak_sentence(out, ffmpeg, clip, pcm, synth_rate, paused_changed, position_changed)
            if pending[0] and not isinstance(reason, int):
                report()  # a sentence shorter than the lead: show it before moving on
            shown = (progress, starts, length, earlier)
            if isinstance(reason, int):
                played = reason - 1
                played_seconds = -1
                sought = True
                continue
            played += 1
            played_seconds += len(pcm) / 2 / speech.sample_rate
            if reason:
                return reason
            if (status or {}).get("source") in AUTOMATIC and hidden_pause(store.load_state()):
                # The panel was hidden: finish the sentence already sent to ffplay, then stop.
                hidden = True
                clip.resume_at = played + 1 if played < len(speech.lines) else 0
                ended = finish()
                if isinstance(ended, int):  # a seek while the end played: go on from there
                    hidden = False
                    played, played_seconds, sought = ended - 1, -1, True
                    continue
                return HIDDEN_REASON if ended == "finished" else ended
    except (OSError, ValueError):
        if not clip.current():
            return _end_reason(clip)
        return "ffplay stopped unexpectedly"
    finally:
        if out is not None:
            _kill(out.proc)
            clear_pidfile(out.proc.pid)


def _read_and_delete(textfile):
    if textfile == "-":
        return sys.stdin.buffer.read().decode("utf-8")
    try:
        return pathlib.Path(textfile).read_text(encoding="utf-8")
    except OSError:
        return ""
    finally:
        try:
            os.unlink(textfile)
        except OSError:
            pass


def worker_mode(textfile, source="hook", background=False, generation=None, cwd="", workspaceId="", entry="", label="", start=1,
                queue_id="", workspace="", agent=""):
    """Wait for the playback queue, then synthesize the reply and play it sentence by sentence."""
    prose = _read_and_delete(textfile).strip()
    if not prose:
        return
    ffplay = find_ffplay()
    if not ffplay:
        store.log_error("ffplay was not found; install FFmpeg and put ffplay on PATH")
        return
    ffmpeg = engines.find_ffmpeg(ffplay)

    if generation is None:
        generation = store.read_stop_generation()
    clip = _Clip(source, background, generation, {"cwd": cwd, "workspaceId": workspaceId})
    try:
        resumed = False
        while True:
            if queue_id and not _wait_for_turn(queue_id, clip, source):
                return
            clip.resume_at = 0
            _read_when_ready(prose, ffplay, ffmpeg, clip, clip.source, cwd, workspaceId, entry, label, start, workspace,
                             agent, resumed)
            if not queue_id or not clip.resume_at or not clip.current():
                return
            # The panel was hidden: wait at the head of the queue and go on from that sentence.
            resumed = clip.resume_at > 1
            start = clip.resume_at
            playqueue.park(queue_id)
    finally:
        if store.skipped_pid() == os.getpid():
            store.skip_path().unlink(missing_ok=True)
        if queue_id:
            playqueue.finish(queue_id)


def _wait_for_turn(queue_id, clip, source):
    """Wait in the queue until this reply is at its head and nothing else plays. While the panel is
    hidden automatic replies stay there."""
    while True:
        verdict = playqueue.claim(queue_id, os.getpid(), hidden_pause(store.load_state()))
        if verdict == "go":
            return True
        if verdict == "asked":
            clip.source = "manual"  # picked by the user: no mute, focus or hidden panel rule applies
            return True
        if verdict == "gone":
            store.log_event(f"skip {source}: removed from the queue")
            return False
        if not clip.current():
            store.log_event(f"skip {source}: {_end_reason(clip)}")
            return False
        time.sleep(PARKED_SECONDS if verdict == "parked" else BLOCK_SECONDS)


def _read_when_ready(prose, ffplay, ffmpeg, clip, source, cwd, workspaceId, entry, label, start, workspace, agent,
                     resumed=False):
    with store.playback_lock():
        # Checked again after waiting, so cancelled or muted replies never leave the queue.
        with store.state_lock():
            state = store.load_state()
            if not clip.live(state):
                if source in ("manual", "selection", "test", "text") or not clip.current():
                    store.log_event(f"skip {source}: {_end_reason(clip)}")
                return
            if source in AUTOMATIC and hidden_pause(state):
                clip.resume_at = max(1, start)  # hidden just now: back to the queue
                return
            voice = state.get("voice") or store.DEFAULT_VOICE
            voice = store.VOICE_ALIASES.get(voice, voice)
            own = workspace_voices.voice_for(state, cwd, workspaceId) if source in (*AUTOMATIC, "manual") else ""
            rate = state.get("rate") or store.DEFAULT_RATE
            workspace_key = workspaceId or cwd or workspace
            said = intro_text(state, source, workspace or cwd, workspace_key, agent, clip.focus)
            if source in AUTOMATIC and workspace_key:
                state["last_read"] = {"workspace": workspace_key, "time": time.time()}
                store.save_state(state)
        fallback = {}
        if own and own != voice:
            if engines.available(own):
                voice, fallback = own, {"fallback": voice}
            else:
                store.log_event(f"workspace voice {own} is not ready: reading with the main voice")
        if source in AUTOMATIC and engines.needs_setup(voice):
            # Installing and downloading always starts from something the user did.
            store.write_status("setup", {"phase": "error", "voice": voice, "message":
                               "This voice is not downloaded yet. Press Try this voice to download it once, then replies are read aloud."})
            store.log_event(f"skip {source}: {voice} is not set up yet")
            return
        store.log_event(f"play {source}: {len(prose)} chars, {voice} @ {rate}" + (" with a workspace intro" if said else ""))
        status = {"source": source, "voice": voice, "preview": " ".join(prose.split())[:90] if state.get("record_history", True) else "", "entry": entry or None}
        if label:
            status["label"] = label
        if source == "selection":
            # Lets a second "read selection" pause this read only when the same text is selected.
            status["digest"] = text_digest(prose)
        if source in AUTOMATIC and (workspace or cwd):
            status["workspace"] = re.split(r"[\\/]", (workspace or cwd).rstrip("/\\"))[-1]
        _seek_path(os.getpid()).unlink(missing_ok=True)
        store.write_status("playback", dict(status, phase="loading"))
        started = time.monotonic()
        try:
            speech = engines.start(prose, voice, rate, clip, ffmpeg, **fallback)
            synth_rate = "+0%" if voice.startswith(("system:", "neutts:")) else rate
            intro = _intro_audio(said, voice, rate, clip, ffmpeg) if said and (start <= 1 or resumed) else None
            reason = _play(ffplay, ffmpeg, clip, speech, synth_rate, status, start, intro)
        finally:
            if store.paused_pid() == os.getpid():
                store.set_paused(None)
            store.clear_status("playback")
            _seek_path(os.getpid()).unlink(missing_ok=True)
        store.log_event(f"end {source} after {time.monotonic() - started:.1f}s: {reason}")
