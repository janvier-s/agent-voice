# AgentVoice panel redesign: short design (approved 2026-12-19)

**Why:** reading things (selection, replays) is the main use; settings are secondary. Labels were dry or ambiguous.

**Layout (top to bottom)**
1. `AgentVoice [ON]` + "Speak replies from Antigravity, Claude Code, Codex and OpenCode."
2. Activity (only while busy): spinner / "Speaking: sentence a of b" progress + Stop.
3. Collapsible **Voice** (collapsed by default): Language, Voice, setup progress, Speed, Volume, "Try this voice".
4. **Read selected text**: "Copy any text, then press Read." + Read button. Linux-only note: "The current selection works without copying." (worker reports platform).
5. **Read again**: [Agent's last reply] [My last prompt]; filter row: Who (All | Agent | Me), Workspace (All + names from entries), ↻ refresh icon button; list with `Me/Agent · Workspace` and Read / Pause / Resume.
6. Collapsible **Options** (collapsed): Read replies aloud; Only the workspace I'm in; Skip background runs; Include OpenCode ("Installs a small AgentVoice add-on in OpenCode.").

Collapsible open state and filters persist (`persist: 'plugin'`).

**Pause:** the playing entry's button becomes Pause, then Resume. Player holds position exactly: while paused it feeds ffplay silence instead of speech (up to ~0.5 s already queued still plays). Pause state lives in a `.voice-pause` file holding the worker pid; Stop and a new read clear it. Worker requests `voice.pause` / `voice.resume`; status reports `paused` and the entry id being read.

**Test line:** generic, explicitly a test, agent-like, translated per voice language:
"This is a voice test. Here's how a typical reply might sound: I've fixed the bug and added a test for it. All 42 tests pass now. One thing I couldn't check: the staging server was down. Should I deploy once it's back? End of test. If you like this voice, you're all set."

**Labels:** manifest setting titles/descriptions match the panel; clearer notices ("Nothing copied: copy some text first.").

**Approaches considered for pause:** SIGSTOP the worker/ffplay (glitchy audio device, wrong pacing after resume) vs silence-feeding in the player (chosen: exact position, no device glitches).

**Non-goals:** per-agent switches.
