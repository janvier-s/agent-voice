# AgentVoice

An Orca plugin that reads your AI agents' final replies aloud, with Piper (the default), Kokoro, system voices or online Microsoft Edge voices.

## Features

- **Sidebar panel** with a speaker icon and a full-width tab bar at the top (Player, History, Settings): a persistent player bar with a round play button, previous, next and stop, plus small Speed, Volume and Voice popups; a transcript that follows the sentence being read (and the heard word when the engine reports it) and pauses following when you scroll; choose engine, language and voice, favourite voices, mute background runs, play a test line, and replay recent replies or prompts. It is an HTML panel (`panel/`) styled only with Orca's theme colours, so it matches light, dark and custom themes.
- **Kokoro** offers seven English voices offline after the initial download. Install uv or Python 3.12 for first use.
- **System voices** use macOS speech, Windows speech or eSpeak NG / eSpeak on Linux. This option appears when voices are available.
- **Sentence navigation** lets you select a sentence during playback. Turn on Save history to see the transcript on Player. The current sentence follows playback. Words are highlighted from the voice's own timing (Edge word boundaries, Piper phoneme alignments) against the audio actually playing; Kokoro and system voices report no word timing, so only the sentence is marked. Use Full transcript to jump beyond the nearby sentences. With history off, use the previous and next controls.
- **Local Piper voices** (32, about 20 languages): run on your machine, start instantly, work offline and are never rate limited. Each is downloaded once on first use (about 60–120 MB).
- **64 online Edge neural voices across 21 languages**, including English (US, UK, Australia), French, Spanish, German, Italian, Portuguese, Dutch, Polish, Russian, Japanese, Chinese, Korean, Arabic, Hindi, Turkish and Swedish. The **Multilingual** language lists every multilingual voice (Andrew, Ava, Brian, Emma, William, Remy, Vivienne, Florian, Seraphina, Giuseppe, Thalita, Hyunsu), which read mixed-language text in one voice.
- **Status bar toggle** and hotkeys for play or pause, stop, previous and next sentence, reading the last reply, prompt or selected text, and turning readback on or off (see [Keyboard shortcuts](#keyboard-shortcuts)).
- **Automatic reply readback for OpenCode 1/2, Claude Code, Codex and Antigravity**, with background-run muting and a queue that plays each accepted reply in full.
- **Specific-response and user-post readback**: the panel lists recent replies and prompts; press the play icon on any entry or use the read-last commands.
- **Selected-text readback**: copy a selection (on Linux the primary selection works directly too) and press `Ctrl+Alt+S` (`Cmd+Option+S` on macOS) or click **Read selected text** in the panel.

## Requirements

- Orca 1.4.300 or later
- Python 3 with `edge-tts` (for online voices)
- `ffplay` and `ffmpeg` from FFmpeg on `PATH`
- For Piper: [uv](https://docs.astral.sh/uv/) or Python 3.10–3.14 (Piper's onnxruntime does not support newer Pythons yet). Piper installs itself into `voice/piper/` the first time a local voice is selected.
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

- `agent-voice.js`: the hybrid OpenCode 1/2 event plugin.
- `agent-voice.config.json`: the AgentVoice scripts folder used by the event plugin.

These files live in OpenCode's global plugin directory:

```text
${XDG_CONFIG_HOME:-~/.config}/opencode/plugins/
```

OpenCode 2 watches this directory and reloads plugin changes automatically; `/reload` forces a reload. The plugin buffers streaming text and speaks only after the root turn succeeds. It reads the complete final assistant message, including multiple sentences and text parts, but not intermediate status messages such as “Subagent launched.” Subagents, unknown-background sessions, and explicit automation turns, even automations targeting a root session, are passed through the existing **Mute background runs** setting. Claude/Codex transcript history is also checked for dispatch and automation markers. Mute is rechecked when a queued clip starts and during playback. OpenCode 2 provenance is snapshotted per assistant message from inbox delivery and step-start events, so queued input cannot rewrite an earlier reply’s classification or prompt text; coalesced replies are grouped by input batch. Direct synthetic events without an inbox ID and OpenCode V1 use best-effort snapshots because those APIs lack delivery correlation. Identical replies in later turns are not suppressed, and cross-process delivery deduplication is atomic.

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
- **Status bar:** one item that follows what AgentVoice is doing. Idle with auto-read on, it is just a bot icon; with auto-read off (or paused because the panel is hidden) it says `Off`. While reading it shows the workspace (with `+N` when N replies are queued) and a click pauses; `Paused` resumes on click. Voice setup and setup errors show in the warning tone, and a click opens the right sidebar if the panel is not showing. When idle, a click turns auto-read on or off. A small stop button appears only while reading. The tooltip shows the full state and the hotkeys.
- **Shortcuts:** see [Keyboard shortcuts](#keyboard-shortcuts).

### Keyboard shortcuts

Anywhere in Orca (Cmd and Option on macOS, Ctrl and Alt elsewhere):

| Action | Windows and Linux | macOS |
| --- | --- | --- |
| Play or pause (reads the last reply when nothing is playing) | `Ctrl+Alt+K` | `Cmd+Option+K` |
| Stop | `Ctrl+Alt+Shift+K` | `Cmd+Option+Shift+K` |
| Previous sentence | `Ctrl+Alt+,` | `Cmd+Option+,` |
| Next sentence | `Ctrl+Alt+.` | `Cmd+Option+.` |
| Skip to the next reply in the queue | `Ctrl+Alt+Shift+.` | `Cmd+Option+Shift+.` |
| Read last reply | `Ctrl+Alt+Shift+R` | `Cmd+Option+Shift+R` |
| Read my last prompt | `Ctrl+Alt+U` | `Cmd+Option+U` |
| Read selected text | `Ctrl+Alt+S` | `Cmd+Option+S` |
| Auto-read on or off | `Ctrl+Alt+V` | `Cmd+Option+V` |

In the AgentVoice panel, while it has focus: `Space` plays or pauses, `Esc` pauses (or closes an open popup), `Left` and `Right` go to the previous or next sentence, `J` and `K` or `Up` and `Down` move between sentences, and `Enter` reads from the sentence in focus. Keys typed into fields, lists and sliders are left alone.

Esc pauses only inside the panel: Orca lets a plugin shortcut be global or per workspace, not "only while reading", and a global Esc would take the key from terminals and editors. Stop and Read last reply moved from `Mod+Alt+X` and `Mod+Alt+R` in 1.25.12, because Orca uses those on macOS for Open Plugins and Rename worktree.
- **Command line:** `python3 "<voice folder>/voice.py" [on|off|toggle|stop|status|test|voice <name>|rate <rate>|volume <0-100>|mute-bg <on|off>]`. Changes made here show up in the panel, settings and status bar within a moment: `.voice-state` is the single source of truth and the worker mirrors it into Orca settings.

### Replaying specific messages and selected text

Recent prompts and replies are saved locally in `.voice-history.json` when automatic readback captures them. The panel's **Read again** list and the **Read last** commands replay any entry through the current voice, speed and volume; manual replay works even while automatic readback is paused, muted, or focused on another workspace. A manual read (an entry, read-last or selected text) stops whatever is playing and clears the queue, so it starts at once.

Selected-text readback uses the platform clipboard tool: copy the selection first on macOS and Windows; on Linux it also tries the primary selection directly. If no clipboard tool or selected text is available, the command reports that nothing was found.

## Settings

The sidebar panel saves changes immediately. The same options are available under **Settings > Plugins > AgentVoice**, including the separate **OpenCode reply readback** switch.

### What is read

Not the noise. Links, commit hashes, IDs, arrows and emoji are left out, and so is a line that only holds links or files. You can turn links and IDs back on. A link's words are still read when they say something; only its address, a file name or words like 'open' and 'view' are left out. A line that only links to a page on your own computer or home network is skipped too. Code gets a short mention and a path is cut to its file name. Messages between bots and Orca's 'Look around' suggestions aren't read.

The switch is **Read links and IDs** (setting `readLinksAndIds`, off by default). The transcript shows the text as it is spoken. Skipped messages are still kept in History.

Piper reports word timing once its `onnx` extra is installed: new Piper installs include it, and an existing install adds it once in the background on the next Piper read.

### Focused workspace

**Focused workspace only** is on by default. Orca’s `workspace:read` API supplies the focused workspace ID and path on startup and whenever the focused workspace changes; agents outside it are muted. Turn the switch off to read all workspaces and keep background activity audible. If no focused workspace can be determined while the switch is on, playback fails closed and remains muted.

### Speech speed

Available choices: **0.75×, 0.85×, 0.95× (Default), 1.05×, 1.15×, 1.25×, 1.32×, 1.5×, 1.64×, 1.75×, 2.0×, 2.53×**.

Speech is produced as whole sentences and played through a single ffplay as raw audio, written at real-time pace slightly ahead of playback. Only complete sentences are played, and silence fills any wait for the next one, so a slow voice service can pause speech between sentences but never cut a word or starve the player. Piper is much faster than real time, so local voices start within a second. Edge TTS is online and is throttled or blocked after heavy use: its finished audio is cached in `voice/.voice-cache/` (last 40 replies) so re-reads need no request, and when Edge cannot start a reply it is read with the local voice for that language instead. Voice and speed are read when a queued reply starts. Changing speed or volume while a reply is playing re-renders the rest of the current sentence from the exact sample reached, so nothing is skipped or repeated; the change is heard within about half a second.

Failures (Edge TTS errors, missing ffplay, crashes) are appended to `.voice-last-error.log` in the voice folder and kept (the file is size-capped); the hooks themselves always stay silent. `.voice-playback.log` records each clip's start, which engine read it, live speed and volume changes, synthesis timing, Piper setup, every stop with what triggered it (panel Stop button, Stop command or hotkey, readback turned off, a newer manual read, `voice.py`), and why each clip ended. Check it when a reply stops early.

Replies take turns. A new automatic reply never interrupts the one you are listening to: it waits in a queue (oldest first, at most 8; past that the oldest waiting reply is dropped, and it stays in History) and plays when the current read ends. A newer turn from the same session replaces that session's reply still waiting. A paused read holds the queue back for 20 seconds at most; then it is set aside (Read again in History plays it) and the next reply starts. Reads you ask for (Read again, a History row, Read selected text) start at once and the queue follows them. **Skip** ends the current read and starts the next queued one, **Clear queue** drops the waiting replies, and **Stop speaking** ends the read and clears the queue. Each accepted reply captures its playback generation atomically. **Stop speaking** advances that generation, kills the current player, and prevents older queued workers from starting, even if they had not begun executing yet.

When a reply comes from another workspace than the last one read (or the last read was more than two minutes ago), and not from the workspace in focus, a soft two-note chime and a short "From <workspace>, <agent>." come first, in the same voice; a workspace such as `02-scratch` is said as "02 scratch". Turn it off with **Say which workspace a reply is from** (setting `announceWorkspace`). The intro is not a transcript line and does not change sentence numbers or word timing.

Tables are not read by default: each one is heard as "A table with N rows." and its rows are left out of the transcript too, so sentence numbers match what you hear. Pipe tables, HTML tables, box-drawing and ASCII tables, and tab or space aligned columns all count; tables inside code blocks stay code. Turn on **Read tables aloud** (setting `readTables`) to hear each row as its cells, comma separated, without the header and never the pipes, dashes or box characters.

Command output, stack traces, test and build summaries, diffs, file lists and trees, JSON, YAML and config are heard as a short mention ("Some command output.", "A diff.", "A list of 4 files."), and long inline commands as "a command". Turn off **Skip technical output** (setting `skipTechnicalOutput`) to go back to only skipping code blocks. Secrets, long random strings, checkbox markers, separators, commit trailers and HTML comments are never read, whatever the setting.

Automatic reading follows the AgentVoice panel: while the panel is not showing (sidebar collapsed or another sidebar tab picked), new replies are saved to History (when Save history is on) and wait in the queue (the latest per session, 8 at most) instead of being read. When the panel shows again they play in order. Replies that waited more than 30 minutes stay in Up next but play only when you pick them. A read already playing finishes its current sentence, stops, and goes on from the next one when the panel is back. Reads you ask for (hotkeys, commands, History) still play. Turn on **Keep reading when the sidebar is collapsed** (setting `readWhenSidebarHidden`) to keep hearing replies with the sidebar closed. Your **Auto-read** preference is never changed by this; the status bar shows the state in effect. Orca closes a hidden panel without notice, so the panel sends a heartbeat every 2 seconds and the worker treats 6 seconds without one as hidden; after a worker restart the panel counts as showing until it reports.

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

Panel icons are from [Lucide](https://lucide.dev) (ISC License, Copyright (c) Lucide Contributors), inlined in `panel/icons.ts`.

The plugin icon is derived from the Lucide [bot](https://lucide.dev/icons/bot) and [speech](https://lucide.dev/icons/speech) icons (ISC License, Copyright (c) 2026 Lucide Icons and Contributors); see `docs/marketing/logo/LICENSE-lucide.txt`.

## Uninstall

Open **Settings → Options → Clean up before uninstall** and confirm. This stops playback, disables automatic readback and removes the OpenCode integration if its files still match this installation. Restart OpenCode if it was running.

Then remove AgentVoice in Orca's plugin settings. Orca removes the installed plugin and its default data directory, including voice downloads, runtime files, history and caches.

If you enabled OpenCode, check its plugins folder (normally `~/.config/opencode/plugins/`). Remove only `agent-voice.js` and `agent-voice.config.json` if they belong to this installation, then restart OpenCode. Turning off the integration stops readback but leaves those files in place.

A custom `voiceDir` stays where you put it. Review its contents before removing any files. Shared programs such as Python, uv and FFmpeg and their package caches are separate from the plugin.
