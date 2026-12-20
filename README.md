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
- For Piper: [uv](https://docs.astral.sh/uv/) or Python 3.10 to 3.14
- For Kokoro: uv or Python 3.12
- For Edge voices: the `edge-tts` Python package
- For OpenCode readback: OpenCode 1.18.29 or later, or OpenCode 2

Piper and Kokoro install themselves the first time you pick one of their voices.

## Quick start

1. Run `orca plugin install janvier-s/agent-voice` and approve it when Orca asks. It runs a local worker, so it needs your approval. A path to a local checkout works too.
2. [Connect your agents](#connect-your-agents). OpenCode needs nothing.
3. Open **AgentVoice** in the right sidebar and press **Agent's last reply**. The default Piper voice downloads once (about 60 to 120 MB).
4. Leave **Auto-read** on, at the top right of the panel, to hear new replies as they arrive.

## Connect your agents

**OpenCode:** no setup. AgentVoice installs a small add-on in OpenCode's global plugins folder (normally `~/.config/opencode/plugins/`) and keeps it current. Turn off **Include OpenCode** to stop reading its replies.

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
| **Piper** (default) | Yes, after download | 32 in 15 languages | Word by word |
| **Kokoro** | Yes, after download | 7 English | By sentence |
| **System** | Yes | Your computer's own: macOS, Windows or eSpeak on Linux (tested on macOS only) | By sentence |
| **Microsoft Edge** | No | 63 in 16 languages, 12 of them multilingual | Word by word |
| **ElevenLabs** | No | Voices available to your API key | By sentence |

Edge is a free online service that can slow down or refuse requests after heavy use. When it cannot start a reply, a local Piper voice reads it instead: one for that language where there is one, otherwise English.

### ElevenLabs

1. Create a restricted ElevenLabs key with **Voices read** and **Text to Speech** permissions. Give the Python process that performs readback access to `ELEVENLABS_API_KEY` in its environment. Start Orca from that environment if your Orca build forwards it to trusted workers. Start external agents and Stop hooks from an environment with the variable as well.
2. In AgentVoice, choose **ElevenLabs (online)** in the engine selector and then choose a voice. If your key only has **Text to Speech** permission, enter the voice ID copied from ElevenLabs in the field shown after the catalog reports the missing permission.
3. In **Settings**, choose an **ElevenLabs TTS model**. Multilingual v2 is the default. The choice applies to every ElevenLabs voice, including workspace voices, starting with the next read. **Refresh settings** reloads models, languages and voices from your account and reapplies your current filters.
   - Use **Language** to browse voices tagged or verified in that language. **Only verified voices** narrows the list to entries verified for both the selected model and language. With **All languages**, a verified entry in any language supported by that model counts.
   - The list updates as you change filters. Choose a voice to change the saved selection.
4. Press **Try this voice** to hear two short Italian sentences. Each uncached sentence is sent separately and can consume credits, including during automatic readback. Highlighting advances by sentence. An overlong sentence may require several requests before its audio can play.

Orca 1.4.316 on Linux passes a filtered environment to plugin workers. The terminal you used to start Orca and the terminals running external hooks can therefore have the key while the worker still reports it missing. On affected builds, use a Python launcher in the **AgentVoice voice folder**. The worker already looks for `.venv/bin/python` there. If that path is in use, create a separate voice folder or move the real Python environment elsewhere and have the launcher call its interpreter.

For example, on a Linux desktop with Secret Service and `secret-tool`, store the key with `secret-tool store --label="AgentVoice ElevenLabs" service elevenlabs account agentvoice` and supply the key at its input prompt. Save this executable script as `<AgentVoice voice folder>/.venv/bin/python` and set its executable bit with `chmod 700`:

```sh
#!/bin/sh
if [ -z "${ELEVENLABS_API_KEY:-}" ] && command -v secret-tool >/dev/null 2>&1; then
  ELEVENLABS_API_KEY="$(secret-tool lookup service elevenlabs account agentvoice 2>/dev/null)"
  export ELEVENLABS_API_KEY
fi
exec /usr/bin/python3 "$@"
```

Set the OpenCode add-on's `AGENT_VOICE_PYTHON` to this executable, or invoke the Stop hook through it, if the external process also starts without the variable. Run the same launcher with `<AgentVoice voice folder>/speak_response.py --elevenlabs-voices` to check the hook environment. It reports credential status and voice metadata without reading any text aloud. Use the launcher with a Python environment that contains `edge-tts` if you also use Edge.

[Voice catalog](https://elevenlabs.io/docs/api-reference/voices/search) · [Text to Speech API](https://elevenlabs.io/docs/api-reference/text-to-speech/convert) · [Multilingual v2](https://elevenlabs.io/docs/overview/models#multilingual-v2)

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

- Automatic picks use your current engine and language. For local voices, downloaded voices come first. Missing local models are downloaded (about 60 to 120 MB each). For ElevenLabs, picks come from the account catalog.
- Pick another voice for any workspace in the list below the switch. Your choice is kept.
- Changing a voice during playback applies to the next read. Speed and volume still apply during the current read.
- Reading an entry from History uses its workspace's voice. Selected text uses the main voice.
- When a voice is unavailable, AgentVoice can use the main voice. If either voice is ElevenLabs, fallback is limited to a main voice that runs offline.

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

- **Edge and ElevenLabs send the text being read** to their respective speech services. This includes automatic reads when enabled. ElevenLabs requires an API key and can consume credits.
- **Piper, Kokoro and system voices speak on your computer.** The internet is used only to download them.
- **History stays on your computer**: the last 60 prompts and replies, in the voice folder. Turn off **Save history** or press **Clear** at any time.
- AgentVoice adds no tracking or analytics. The ElevenLabs integration uses your ElevenLabs account.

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
- Voices by [Piper](https://github.com/OHF-Voice/piper1-gpl) and [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M), and online through [edge-tts](https://github.com/rany2/edge-tts).

## License

MIT
