# AgentVoice

**Hear what your agents say.** AgentVoice reads every Claude Code, Codex, OpenCode and Antigravity reply aloud in Orca, so you can look away from the screen and still know what happened.

![Hear your agents: the AgentVoice player up close, with the spoken word highlighted](images/cover.png)

## Highlights

- **Replies read as they arrive**, one at a time and in full. New ones wait their turn in Up next.
- **Natural voices that work offline.** Piper and Kokoro run on your own computer, with no account.
- **Follow along word by word.** Click any sentence to jump there.
- **Only what is worth hearing.** Links, hashes, tables, command output and diffs are left out or mentioned briefly.
- **Replay anything** from History: replies, your own prompts, or any text you copy.
- **Quiet when it should be.** It skips background runs and other workspaces, waits while the panel is hidden, and stays quiet during calls.
- **A voice per workspace**, if you like, so you know which agent is talking.
- **Looks at home in Orca**, in light, dark and custom themes.

| | |
| --- | --- |
| ![Follow every word: the transcript with the spoken word highlighted](images/screenshot-1-player.png) | ![Change voice live: the voice popup](images/screenshot-2-controls.png) |
| ![Replay any reply: the History page](images/screenshot-3-history.png) | ![Voices, even offline: the voice picker](images/screenshot-4-voices.png) |

![Fits your theme: the panel in a light and a dark theme](images/screenshot-5-themes.png)

## Requirements

- Orca 1.4.300 or later
- Python 3, plus `ffplay` and `ffmpeg` (FFmpeg) on your `PATH`
- For Piper: [uv](https://docs.astral.sh/uv/) or Python 3.11 to 3.14
- For Kokoro: uv or Python 3.12
- For NeuTTS: uv or Python 3.11 to 3.14 (Apple Silicon with macOS 13 or newer, or 64-bit Linux/Windows)
- For Edge voices: the `edge-tts` Python package
- For OpenCode readback: OpenCode 1.18.29 or later, or OpenCode 2

Piper, Kokoro and NeuTTS install themselves the first time you pick one of their voices.

## Quick start

1. Run `orca plugin install janvier-s/agent-voice` and approve it when Orca asks. It runs a local worker, so it needs your approval. A path to a local checkout works too.
2. [Connect your agents](#connect-your-agents). OpenCode can be enabled in **Settings → General**.
3. Open **AgentVoice** in the right sidebar and press **Last reply here** to hear the latest reply from the current workspace. The default Piper voice downloads once (about 60 to 120 MB). Automatic replies are read once it is there.
4. Leave **Auto-read** on, at the top right of the panel, to hear new replies as they arrive.

## Connect your agents

**OpenCode:** turn on **Include OpenCode** in **Settings → General**. AgentVoice installs its add-on in OpenCode's global plugins folder (`~/.config/opencode/plugins/` or `$OPENCODE_CONFIG_DIR/plugins/`) and removes those files when you turn the setting off.

**Claude Code, Codex and Antigravity:** point the agent's Stop hook at `speak_response.py` in the voice folder:

```json
{
  "hooks": {
    "Stop": [
      { "hooks": [{ "type": "command", "command": "python3 \"<voice folder>/speak_response.py\"" }] }
    ]
  }
}
```

The voice folder is `<Orca data>/plugins-data/janvier-s.agent-voice/voice`, unless you set **Voice scripts folder**. It survives plugin updates.

## Voices

| Engine | Offline | Voices | Highlighting |
| --- | --- | --- | --- |
| **Piper** (default) | Yes, after download | 32 starter voices; browse the official catalog in Settings | Word by word |
| **Kokoro** | Yes, after download | 49 voices in 8 languages (English US and UK, Chinese, Spanish, French, Hindi, Italian, Portuguese) | Word by word (Chinese: by sentence) |
| **NeuTTS** | Yes, after download | 33 voices in 9 languages (English US and UK, French, German, Spanish, Italian, Portuguese, Japanese, Korean, Chinese) | Word by word |
| **System** | Yes | Your computer's own: macOS, Windows or eSpeak on Linux (tested on macOS only) | By sentence |
| **Microsoft Edge** | No | 63 in 16 languages, 12 of them multilingual | Word by word |

Edge is a free online service that can slow down or refuse requests after heavy use. When it cannot start a reply, a local Piper voice reads it instead: one for that language where there is one, otherwise English.

## Keyboard shortcuts

Anywhere in Orca:

| Action | macOS | Windows and Linux |
| --- | --- | --- |
| Play or pause (reads the last reply when nothing is playing) | `Cmd+Option+K` | `Ctrl+Alt+K` |
| Stop and clear the queue | `Cmd+Option+Shift+K` | `Ctrl+Alt+Shift+K` |
| Previous sentence | `Cmd+Option+,` | `Ctrl+Alt+,` |
| Next sentence | `Cmd+Option+.` | `Ctrl+Alt+.` |
| Skip to the next reply | `Cmd+Option+Shift+.` | `Ctrl+Alt+Shift+.` |
| Read last reply | `Cmd+Option+Shift+R` | `Ctrl+Alt+Shift+R` |
| Read my last prompt | `Cmd+Option+U` | `Ctrl+Alt+U` |
| Read selected text (copy it first) | `Cmd+Option+S` | `Ctrl+Alt+S` |
| Auto-read on or off | `Cmd+Option+V` | `Ctrl+Alt+V` |

In the panel, while it has focus:

| Key | Action |
| --- | --- |
| `Space` | Play or pause |
| `Esc` | Close an open popup, otherwise pause |
| `Left`, `Right` | Previous or next sentence |
| `J`, `K` or `Down`, `Up` | Move to the next or previous sentence |
| `Enter` | Read from the sentence in focus |

Keys typed into fields, lists and sliders are left alone. On Linux, selected text is read without copying when the selection is available.

## How reading works

### Queue and Up next

- A new reply never interrupts the one you are hearing. It waits in **Up next**, under the player, with its workspace and a short preview.
- The queue holds 8 replies. When it is full, the oldest is dropped. A newer reply from the same session replaces the one still waiting.
- Press play on a waiting reply to hear it now, **Skip** for the next one, or **Clear queue** to drop them all.
- Replies you ask for yourself start at once, and the queue goes on after them.
- A paused read holds the queue for 20 seconds. Then the next reply starts, and the paused one can be replayed from History.
- When a saved agent reply is shown in the transcript, **Open agent** takes you to its Orca workspace, whether or not it is currently being read.

### When the panel is hidden

If the sidebar is collapsed or shows another tab, the current read finishes its sentence and stops, and new replies wait. When the panel is back, the read goes on and the waiting replies play in order.

Replies held for more than 30 minutes are marked **Waiting for you** and play only when you pick them. Replies you ask for yourself always play.

Turn on **Keep reading when the sidebar is collapsed** to hear replies either way.

### Quiet mode for calls

Press the moon button at the top of the panel and choose 30 minutes, 1 hour or until you turn it off. Reading stops at once. New replies are saved to History and wait in **Up next**, marked **Waiting for you**. They play only when you pick them, also after quiet mode ends. Replies you ask for yourself still play.

Quiet mode does not change **Auto-read**, and it ends on time even with the panel closed or after a restart. The commands **AgentVoice: Quiet for 30 Minutes** and **AgentVoice: Turn Off Quiet Mode** do the same. They have no shortcut by default.

### A voice for each workspace

Turn on **A different voice for each workspace** in Settings to know by ear which agent is talking. The first workspace keeps your main voice. Each other workspace gets its own when it first has a reply, and keeps it.

- Voices are picked from your current engine and language, male and female in turn, those already downloaded first. If you have fewer than two besides the main one, the missing ones are downloaded (about 60 to 120 MB each) and the progress shows in the panel and the status bar.
- Pick another voice for any workspace in the list below the switch. Your choice is kept.
- Reading an entry from History uses its workspace's voice. Selected text uses the main voice.
- When a voice is not available, the main voice reads instead.

### Workspace intro

A reply from another workspace starts with a soft chime and a short "From dashboard, Claude." You hear it when the workspace changes, or after two minutes without a read, but never for the workspace in focus.

By default only the workspace you are in is read, so turn off **Current workspace only** to hear the others.

### What is left out

| Content | What you hear | Setting |
| --- | --- | --- |
| Links, commit hashes and IDs | Nothing, though a link's words are read when they say something | **Read links and IDs** (off) |
| Tables | "A table with 5 rows." | **Read tables aloud** (off) |
| Command output, stack traces, diffs, file lists, JSON, YAML and config | A short mention, such as "A diff." | **Read technical output** (off) |
| Code blocks | A short mention | Always |
| File paths | The file name | Always |
| Emoji, arrows, separators, and keys or tokens it recognises | Nothing | Always |

The transcript shows the text as it is spoken.

### Status bar

One item follows what AgentVoice is doing:

| Status | What it shows | Click |
| --- | --- | --- |
| Idle | A bot icon | Turns auto-read off |
| Auto-read off, or waiting for the panel | `Off` | Turns auto-read on or off |
| Quiet mode | `Quiet`, with the end time in the tooltip | Ends quiet mode |
| Reading | The workspace, and `+2` when two replies wait | Pauses |
| Paused | `Paused` | Resumes |

A stop button appears while reading. Setup progress and errors show here too.

## Settings

Change them on the panel's **Settings** page or in **Settings > Plugins > AgentVoice**. Both stay in step. Speed and volume changes are heard within about half a second, without losing your place.

Open **Voice library** in the panel Settings to turn voices on or off; disabled voices are not used by workspace assignments. Filter the library by engine, language or gender, or search by name or voice ID. Browse the official Piper catalog there by voice, language or model ID. Adding a Piper voice does not download it immediately: its model and matching config download from the official repository the first time you use it. Check the linked model card for its license and attribution. Kokoro's full voice set is included in its shared model archive.

<details>
<summary>Advanced: command line and OpenCode overrides</summary>

```sh
python3 "<voice folder>/voice.py" [on|off|toggle|stop|status|test|voice <name>|rate <rate>|volume <0-100>|mute-bg <on|off>]
```

The OpenCode add-on (`agent-voice.js` and `agent-voice.config.json`) speaks only the final message, after the turn succeeds. These environment variables override its defaults:

- `AGENT_VOICE_OPENCODE_CONFIG_DIR`, or the standard `OPENCODE_CONFIG_DIR`: the OpenCode config folder
- `AGENT_VOICE_SCRIPT`, `AGENT_VOICE_VOICE_DIR` and `AGENT_VOICE_PYTHON`: the script, voice folder and Python to use

</details>

## Privacy

- **Only Edge voices send your text anywhere.** They send the text being read to Microsoft's online speech service, and the panel says so when you pick one.
- **Piper, Kokoro, NeuTTS and system voices speak on your computer.** NeuTTS's own usage reports are turned off. The internet is used to fetch Piper catalog metadata and download voice models.
- **History stays on your computer**: the last 60 prompts and replies, in the voice folder. Turn off **Save history** or press **Clear** at any time.
- No tracking, no analytics, no account.

## Troubleshooting

- **Nothing is read.** Check that **Auto-read** is on, quiet mode is off, the panel is showing, the agent runs in the workspace you are in, and `ffplay` is on your `PATH`.
- **Claude Code, Codex or Antigravity is silent.** Check the Stop hook and its path to the voice folder.
- **OpenCode is silent.** Check that **Include OpenCode** is on, then run `orca plugin restart janvier-s.agent-voice`.
- **The first read is slow.** The voice is downloading, and the panel shows progress.
- **Edge pauses between sentences.** Switch to a Piper or Kokoro voice.
- **A reply stopped early.** In the voice folder, `.voice-playback.log` records why each read ended and `.voice-last-error.log` keeps errors. `orca plugin logs janvier-s.agent-voice` shows the worker log.

## Uninstall

1. In the panel, open **Settings**, press **Clean up before uninstall** and confirm. This stops playback, turns off auto-read and removes the OpenCode add-on if it belongs to this installation. Restart OpenCode if it was running.
2. Remove AgentVoice in Orca's plugin settings. Its data folder goes too, with voices, history and caches.
3. Remove the Stop hook if you added one.

A custom voice folder stays where you put it. Python, uv and FFmpeg are not touched.

## Development

```sh
orca plugin validate .
orca plugin check .
orca plugin test .
node --test opencode/agent-voice.test.js
python3 -m unittest discover -s voice -p 'test_*.py'
```

See [CHANGELOG.md](CHANGELOG.md) for what changed and [docs/marketing](docs/marketing/README.md) for how the images are made.

## Credits

- Panel icons from [Lucide](https://lucide.dev) (ISC License, Copyright (c) Lucide Contributors), inlined in `panel/icons.ts`.
- Language flags from [circle-flags](https://github.com/HatScripts/circle-flags) (MIT License, Copyright (c) HatScripts), inlined in `panel/flags.ts`.
- The AgentVoice logo is derived from the Lucide [bot](https://lucide.dev/icons/bot) and [speech](https://lucide.dev/icons/speech) icons (ISC License, Copyright (c) 2026 Lucide Icons and Contributors). See [LICENSE-lucide.txt](docs/marketing/logo/LICENSE-lucide.txt).
- Voices by [Piper](https://github.com/OHF-Voice/piper1-gpl), [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M) and [NeuTTS](https://huggingface.co/neuphonic/neutts-mini-1) (NeuTTS Open License 1.1, downloaded with the model), and online through [edge-tts](https://github.com/rany2/edge-tts).

## License

MIT
