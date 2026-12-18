# AgentVoice

An Orca plugin that reads your AI agents' final replies aloud with Microsoft Edge neural voices.

## Features

- **Sidebar panel** with a speaker icon: choose language and voice, adjust speed and volume, mute background runs, play a test line, stop playback, and replay recent replies or prompts.
- **60 neural voices across 21 languages**, including English (US, UK, Australia), French, Spanish, German, Italian, Portuguese, Dutch, Polish, Russian, Japanese, Chinese, Korean, Arabic, Hindi, Turkish and Swedish.
- **Status bar toggle** and hotkeys (`Mod+Alt+V` toggles readback, `Mod+Alt+X` stops playback, `Mod+Alt+S` reads selected text, `Mod+Alt+R` reads the last reply, `Mod+Alt+U` reads the last prompt).
- **Automatic reply readback for OpenCode 1/2, Claude Code, Codex and Antigravity**, with background-run muting and a queue that plays each accepted reply in full.
- **Specific-response and user-post readback**: the panel lists recent replies and prompts; click **Read** on any entry or use the read-last commands.
- **Selected-text readback**: copy a selection (on Linux the primary selection works directly too) and press `Mod+Alt+S` or click **Read selected text** in the panel.

## Requirements

- Orca 1.4.300 or later
- Python 3 with `edge-tts`
- `ffplay` from FFmpeg on `PATH`
- OpenCode 1.18.29+ or OpenCode 2 for OpenCode readback (optional)

## Install

Install the plugin from GitHub, then approve the trusted-worker plugin when Orca prompts you:

```sh
orca plugin install janvier-s/agent-voice
```

To install a local checkout instead:

```sh
orca plugin install /path/to/agent-voice
```

### OpenCode

No Stop hook or `opencode.json(c)` edit is needed. When the Orca worker starts, and whenever its settings change, it installs or updates:

- `agent-voice.js` — the hybrid OpenCode 1/2 event plugin.
- `agent-voice.config.json` — the AgentVoice scripts folder used by the event plugin.

These files live in OpenCode's global plugin directory:

```text
${XDG_CONFIG_HOME:-~/.config}/opencode/plugins/
```

OpenCode 2 watches this directory and reloads plugin changes automatically; `/reload` forces a reload. The plugin buffers streaming text and speaks only after the root turn succeeds. It reads the complete final assistant message, including multiple sentences and text parts, but not intermediate status messages such as “Subagent launched.” Subagents, unknown-background sessions, and explicit automation turns—even automations targeting a root session—are passed through the existing **Mute background runs** setting. Claude/Codex transcript history is also checked for dispatch and automation markers. Mute is rechecked when a queued clip starts and during playback. OpenCode 2 provenance is snapshotted per assistant message from inbox delivery and step-start events, so queued input cannot rewrite an earlier reply’s classification or prompt text; coalesced replies are grouped by input batch. Direct synthetic events without an inbox ID and OpenCode V1 use best-effort snapshots because those APIs lack delivery correlation. Identical replies in later turns are not suppressed, and cross-process delivery deduplication is atomic.

The worker uses the same Python virtualenv and `.voice-state` as **Test voice**, so the sidebar's voice, speed, volume, enable, and background-mute controls apply to OpenCode too. Changing **Voice scripts folder** updates the OpenCode configuration automatically. Disable **OpenCode reply readback** to turn off only this integration.

For a custom install, `AGENT_VOICE_OPENCODE_CONFIG_DIR` overrides the exact OpenCode config root used by the Orca worker; the standard `OPENCODE_CONFIG_DIR` is honored too. The OpenCode plugin also accepts `AGENT_VOICE_SCRIPT`, `AGENT_VOICE_VOICE_DIR`, and `AGENT_VOICE_PYTHON` environment overrides. It never invokes a shell, so paths and reply text are passed without shell interpolation on macOS, Linux, and Windows.

If installation failed, check **Settings > Plugins > AgentVoice > OpenCode reply readback** is on, then run `orca plugin restart janvier-s.agent-voice` and inspect `orca plugin logs janvier-s.agent-voice`.

### Claude Code, Codex, and Antigravity

The plugin keeps its Python voice scripts and state in the **voice folder**: Orca's per-plugin data folder (`<Orca data>/plugins-data/janvier-s.agent-voice/voice`, which survives plugin updates) unless **Voice scripts folder** is set. The worker copies the scripts (`speak_response.py`, `store.py`, `transcripts.py`, `player.py`, `voice.py`) there and keeps them current. Point your agent Stop hook at `speak_response.py` in that folder:

```json
{
  "hooks": {
    "Stop": [
      { "hooks": [{ "type": "command", "command": "python3 \"<voice folder>/speak_response.py\"" }] }
    ]
  }
}
```

OpenCode does not use this Stop hook; it uses the bundled event plugin above.

## Controls

- **Sidebar:** Open AgentVoice from the right-sidebar activity bar. The **Read again** card lists recent replies and prompts with a **Read** button, plus **Read last reply**, **Read last prompt**, and **Read selected text**.
- **Status bar:** Click `Voice: Andrew` / `Voice: OFF` to toggle readback, or `Stop TTS` to cancel current and queued playback.
- **Shortcuts:** `Mod+Alt+V` toggles readback; `Mod+Alt+X` cancels current and queued playback; `Mod+Alt+S` reads the clipboard selection; `Mod+Alt+R` reads the last reply; `Mod+Alt+U` reads the last prompt.
- **Command line:** `python3 "<voice folder>/voice.py" [on|off|toggle|stop|status|test|voice <name>|rate <rate>|volume <0-100>|mute-bg <on|off>]`. Changes made here show up in the panel, settings and status bar within a moment: `.voice-state` is the single source of truth and the worker mirrors it into Orca settings.

### Replaying specific messages and selected text

Recent prompts and replies are saved locally in `.voice-history.json` when automatic readback captures them. The panel's **Read again** list and the **Read last** commands replay any entry through the current voice, speed and volume; manual replay works even while automatic readback is paused, muted, or focused on another workspace.

Selected-text readback uses the platform clipboard tool: copy the selection first on macOS and Windows; on Linux it also tries the primary selection directly. If no clipboard tool or selected text is available, the command reports that nothing was found.

## Settings

The sidebar panel saves changes immediately. The same options are available under **Settings > Plugins > AgentVoice**, including the separate **OpenCode reply readback** switch.

### Focused workspace

**Focused workspace only** is on by default. Orca’s `workspace:read` API supplies the focused workspace ID and path on startup and whenever the focused workspace changes; agents outside it are muted. Turn the switch off to read all workspaces and keep background activity audible. If no focused workspace can be determined while the switch is on, playback fails closed and remains muted.

### Speech speed

Available choices: **0.75×, 0.85×, 0.95× (Default), 1.05×, 1.15×, 1.25×, 1.32×, 1.5×, 1.64×, 1.75×, 2.0×, 2.53×**.

Each reply is streamed straight from Edge TTS into ffplay as audio arrives, so speech starts with the first audio instead of after the whole reply is synthesized, with no pauses between pieces. This matters because Edge TTS speed varies a lot: from well under a second for a long reply to slower than playback when the service is busy or throttling. Voice and speed are read when a queued reply starts. Changing speed while a reply is playing updates it live: playback resumes from the current position at the new tempo (volume changes apply the same way).

Failures (Edge TTS errors, missing ffplay, crashes) are appended to `.voice-last-error.log` in the voice folder; the hooks themselves always stay silent.

Automatic replies wait for the current clip instead of interrupting it. Each accepted reply captures its playback generation atomically. **Stop speaking** advances that generation, kills the current player, and prevents older queued workers from starting—even if they had not begun executing yet.

## Development checks

```sh
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
node --test opencode/agent-voice.test.js
python3 -m unittest discover -s voice -p 'test_*.py'
```

## License

MIT
