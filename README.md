# AgentVoice

An Orca plugin that reads your AI agents' final replies aloud with Microsoft Edge neural voices.

## Features

- **Sidebar panel** with a speaker icon: choose language and voice, adjust speed and volume, mute background runs, play a test line, or stop playback.
- **60 neural voices across 21 languages**, including English (US, UK, Australia), French, Spanish, German, Italian, Portuguese, Dutch, Polish, Russian, Japanese, Chinese, Korean, Arabic, Hindi, Turkish and Swedish.
- **Status bar toggle** and hotkeys (`Mod+Alt+V` toggles readback, `Mod+Alt+X` stops playback).
- **Automatic reply readback for OpenCode 1/2, Claude Code, Codex and Antigravity**, with background-run muting and a queue that plays each accepted reply in full.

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

The plugin bundles its Python voice scripts. Point your agent Stop hook at `voice/speak_response.py`:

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

- **Sidebar:** Open AgentVoice from the right-sidebar activity bar.
- **Status bar:** Click `Voice: Andrew` / `Voice: OFF` to toggle readback, or `Stop TTS` to cancel current and queued playback.
- **Shortcuts:** `Mod+Alt+V` toggles readback; `Mod+Alt+X` cancels current and queued playback.
- **Command line:** `python3 voice/voice.py [on|off|toggle|stop|status|test|voice <name>|rate <delta>|volume <0-100>|mute-bg <on|off>]`.

## Settings

The sidebar panel saves changes immediately. The same options are available under **Settings > Plugins > AgentVoice**, including the separate **OpenCode reply readback** switch.

### Focused workspace

**Focused workspace only** is on by default. Orca’s `workspace:read` API supplies the focused workspace ID and path on startup and whenever the focused workspace changes; agents outside it are muted. Turn the switch off to read all workspaces and keep background activity audible. Orca does not expose exact agent/chat-tab focus to plugins, so this filter is workspace-granular rather than tab-granular. If no focused workspace can be determined while the switch is on, playback fails closed and remains muted.

### Speech speed

Existing speed choices are preserved. The custom geometric scale uses the ratio `1.64 / 1.32 = 1.242424…` and adds:

| Multiplier | Edge TTS rate |
| --- | --- |
| 0.86× | −14% |
| 1.06× | +6% |
| 1.32× | +32% |
| 1.64× | +64% |
| 2.04× | +104% |
| 2.53× | +153% |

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
