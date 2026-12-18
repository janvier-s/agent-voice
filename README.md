# AgentVoice

An Orca plugin that reads your AI agents' final replies aloud with Microsoft Edge neural voices.

## Features

- **Sidebar panel** with a speaker icon: choose language and voice, adjust speed and volume, mute background runs, play a test line, or stop playback.
- **60 neural voices across 21 languages**, including English (US, UK, Australia), French, Spanish, German, Italian, Portuguese, Dutch, Polish, Russian, Japanese, Chinese, Korean, Arabic, Hindi, Turkish and Swedish.
- **Status bar toggle** and hotkeys (`Mod+Alt+V` toggles readback, `Mod+Alt+X` stops playback).
- **Hooks for Claude Code, Codex and Antigravity**, with background-run muting.

## Requirements

- Orca 1.4.300 or later
- Python 3 with `edge-tts`
- `ffplay` from FFmpeg on `PATH`

## Install

Install the plugin from GitHub, then approve the trusted-worker plugin when Orca prompts you:

```sh
orca plugin install janvier-s/agent-voice
```

To install a local checkout instead:

```sh
orca plugin install /path/to/agent-voice
```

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

## Controls

- **Sidebar:** Open AgentVoice from the right-sidebar activity bar.
- **Status bar:** Click `Voice: Andrew` / `Voice: OFF` to toggle readback, or `Stop TTS` to silence playback.
- **Shortcuts:** `Mod+Alt+V` toggles readback; `Mod+Alt+X` stops active playback.
- **Command line:** `python3 voice/voice.py [on|off|toggle|stop|status|test|voice <name>|rate <delta>|volume <0-100>|mute-bg <on|off>]`.

## Settings

The sidebar panel saves changes immediately. The same options are available under **Settings > Plugins > AgentVoice**.

## License

MIT
