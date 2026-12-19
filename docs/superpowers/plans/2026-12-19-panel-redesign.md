# AgentVoice panel redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reorder the panel around reading, add Pause/Resume on the playing entry, history filters, and a localized test line.

**Architecture:** Python player gains a pause flag (silence-feeding, exact position); playback status reports `paused` and the history `entry` id. Worker exposes `voice.pause`/`voice.resume` and the platform in `Activity`. Panel is rebuilt from Orca components (Collapsible, RadioGroup, Select, IconButton).

**Tech Stack:** Python 3 (voice/), TypeScript Orca plugin (src/), `orca plugin test`, `python3 -m unittest`.

**Spec:** `docs/superpowers/specs/2026-12-19-panel-redesign-design.md`

## Global Constraints

- Copy exactly as in the spec (header line, card titles, option labels, test line).
- Don't commit unless the user asks; install with `orca plugin install . --approve <fp>` after all tests pass (standing approval).
- Version 1.15.0.

## Review Focus

- Pause pressed, then Stop: must stop and clear pause (next read must not start paused).
- Pause pressed, then a new reply arrives automatically: new read starts unpaused.
- Pause held for minutes: ffplay must not exit or underrun audibly on resume (silence keeps it fed).
- Live speed change while paused: applies on resume without losing words.
- Filters hiding every entry: show "No messages match these filters."

---

### Task 1: Pause/resume in the player

**Files:** Modify `voice/store.py`, `voice/player.py`, `voice/speak_response.py`; Test `voice/test_speak_response.py`

**Interfaces: Produces:**
- `store.PAUSE = HERE / ".voice-pause"`; `store.set_paused(pid: int | None)`; `store.paused_pid() -> int | None`
- `player.pause() -> bool`, `player.resume() -> bool` (True when a playback was affected)
- CLI: `speak_response.py --pause` / `--resume`
- Playback status gains `"paused": bool` and `"entry": str | None` (entry id passed via `spawn_worker(..., entry=id)`)

- [ ] Test `test_pause_feeds_silence_and_resumes_at_the_same_sample`: with pause set mid-sentence, `_Output.write` calls receive only zeros until resume, then the remaining PCM bytes in order (concatenated speech bytes == original).
- [ ] Test `test_stop_and_new_reads_clear_pause`: `stop_previous()` and `spawn_worker()` clear `.voice-pause`.
- [ ] Implement: in `_speak_sentence`, before each block, while `store.paused_pid() == os.getpid()` write `BLOCK_SECONDS` of silence and update status `paused: True`.
- [ ] Run `cd voice && python3 -m unittest test_speak_response` → OK.

### Task 2: Localized test line

**Files:** Create `voice/samples.py`; Modify `voice/voice.py`; Test `voice/test_speak_response.py`

**Interfaces: Produces:** `samples.test_line(voice_id: str) -> str` (language from voice id: `piper:fr_FR-…` → `fr`, `fr-FR-…Neural` → `fr`; unknown → English).

- [ ] Test `test_test_line_is_localized`: English text equals spec copy exactly; `piper:fr_FR-siwis-medium` returns French; `xx-YY-Foo` returns English; every language code in `src/voices.ts` LANGUAGES has an entry.
- [ ] Implement with a dict covering every language in `src/voices.ts` (translations of the spec line).
- [ ] `voice.py test` uses `samples.test_line(state["voice"])`. Run tests → OK.

### Task 3: Worker requests, platform, labels

**Files:** Modify `src/protocol.ts`, `src/worker.ts`, `src/state.ts`, `orca-plugin.json`; Test `src/worker.test.ts`

**Interfaces: Produces:**
- Requests `'voice.pause'`, `'voice.resume'`: `{ output: SpeakResult }` (run `--pause`/`--resume`)
- `PlaybackStatus` gains `paused?: boolean; entry?: string | null`
- `Activity` gains `platform: string` (`process.platform`)
- Manifest titles: "Read replies aloud", "Only the workspace I'm in", "Skip background runs", "Include OpenCode" with spec descriptions; version 1.15.0.

- [ ] Test: mounted worker answers `voice.pause` by running speak script with `--pause` (mock spawn as existing tests do).
- [ ] Implement; `orca plugin test .` → pass.

### Task 4: Panel redesign

**Files:** Modify `src/panel.tsx`, `src/panel.check.ts`; Test `src/panel.test.tsx`

**Interfaces: Consumes:** Task 3 requests and `Activity` fields.

- [ ] Tests: section order (header text, Voice, Read selected text, Read again, Options); Linux note only when `platform === 'linux'`; Who filter "Me" hides agent entries; Workspace filter lists distinct names; playing entry (`playback.entry === id`, not paused) shows Pause button, paused shows Resume; empty filter result text.
- [ ] Implement layout per spec; collapsible open state and filters in `atom(key, …, { persist: 'plugin' })`.
- [ ] `orca plugin test .`, `orca plugin check .`, tsc (`/tmp/av-tsc`) → clean. Install 1.15.0.
