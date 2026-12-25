# Changelog

Notable changes to AgentVoice. Small fixes are grouped with the release they shipped in.

## 1.31.3

- Fixed **Open agent** wrongly reporting live managed chat agents as finished when `agents.list` omits them or uses the provider's inner session ID instead of `orcaSessionId`.

## 1.31.2

- Changed the default engine to **NeuTTS** and the default voice to **Mike** (`neutts:mike`, English US).

## 1.31.1

- Filtered Markdown leaf and container directives (such as Orca's `::orca-visual{...}` inline visual tags) out of spoken text.
- Coordinator replies triggered by a dispatched worker's `worker_done` completion notice now auto-read aloud, while dispatched workers themselves and other agent-to-agent mail stay muted.

## 1.31.0

- Added 11 curated US and UK English voices to **NeuTTS** (Sylvia, Celine, Maria, John, Phil, Mike for English US; Cori, Helen, Oliver, George, Arthur for English UK — 33 NeuTTS voices total), downloaded on demand from `janvier-s/agent-voice-models@neutts-en-voices-v1` with SHA-256 verification.
- Removed the NeuTTS license notice banner from the voice picker.

## 1.30.0

- Added **NeuTTS** (NeuTTS Mini 1) as a third offline local TTS engine with 22 built-in voices across 9 languages, word-by-word highlighting, Apple Neural Engine acceleration on Apple Silicon M2+, and zero-account first-use setup from `janvier-s/agent-voice-models`.
- Added opt-in **Keep NeuTTS warm** setting (off by default) to keep NeuTTS loaded between replies for faster startup (about 300 MB of memory; stops by itself after 10 minutes without a read).
- OpenCode integration (`Include OpenCode`) is now opt-in (default off), displays its target path (`~/.config/opencode/plugins/`), and cleanly removes AgentVoice's files when turned off.
- Installs and downloads now start only from something you do: picking or trying a voice, a read you start, or changing a setting. Starting the plugin or an automatic reply never does; if the voice is not there yet, the panel says how to download it.
- Every package is pinned (`piper-tts[alignment]==1.9.2`, `onnx==1.24.0`, `kokoro-onnx==0.6.1`, `neutts==2.0.1`), Piper voices come from a fixed revision of `rhasspy/piper-voices`, and every downloaded model is checked before it is put in place.
- Without uv, the local engines now need Python 3.11 or newer.

## 1.29.8

- Open agent works for any agent still listed in Orca, including chat agents (no terminal) and ones that finished their turn; it is refused only once the agent is closed.

## 1.29.6

- Pause is near-instant (about 20 ms instead of about 1 s): the player stops at once and resumes from the same spot. The heard position and word highlighting now follow the audio clock.

## 1.29.5

- Pause behaves as before (an attempt to stop the audio player outright caused repeated, crackling audio, and was reverted).
- The speed, volume and voice panels open above their buttons instead of above the player card.

## 1.29.3

- The Read selection hint sits to the right of its button.

## 1.29.2

- Fixed "Could not save: value: Invalid input" when clicking the Settings section tabs.

## 1.29.1

- Stop and Next icons are the same size, so they line up.

## 1.29.0

- Settings has its own section tabs: Voices, Reading and General.
- Next and Stop use the plain outline Lucide icons, and the round play and pause button uses the Lucide play and pause shapes.

## 1.28.3

- The waiting-count circle on Next only shows when a reply is waiting.

## 1.28.2

- Removed the Previous button and the separate Skip button. Next now skips to the next waiting reply (with the waiting count) and is off when none is waiting. Sentence stepping stays on the keys and global shortcuts.

## 1.28.1

- Open agent also shows while a reply is read live or queued, not only after it finishes.
- The Next button jumps to the next waiting reply; the arrow keys still step by sentence.
- Piper voice catalog and panel redesign (in progress).

## 1.28.0

- Open the Orca workspace for a displayed agent reply directly from the transcript, even when it is not being read.

## 1.27.0

- A different voice for each workspace (off by default), so you know which agent is talking. Voices are picked from the current engine and language, downloaded ones first, and stay the same. The first workspace keeps your main voice. Change each one in Settings. Replays from History use their workspace's voice.
- Quiet mode for calls: the moon button in the panel header stops reading for 30 minutes, 1 hour or until you turn it off. New replies wait in Up next and never start by themselves, even when quiet mode ends. Commands: Quiet for 30 Minutes and Turn Off Quiet Mode.

## 1.26.0

- Settings: Read technical output (off by default) replaces Skip technical output. Your choice is carried over.
- The language list shows a round flag next to each language, in Settings and in the voice popup. The Flags switch is gone.
- Say the workspace name shows as off while Current workspace only is on, since it has no effect then. Your choice comes back when you turn that off.

## 1.25.23

- Settings are grouped into categories.

## 1.25.22

- New cover and screenshots: much bigger text and close-ups of the panel.

## 1.25.21

- Panel icons: new ones for the skip and verse buttons, and an icon that shows whether Auto-read is on.

## 1.25.20

- Panel icons: new ones for the Player tab and Read selection.

## 1.25.19

- Status bar tooltips are one short line: the state, and what a click does.

## 1.25.18

- New logo: the Lucide bot with sound waves at mouth level (Lucide, ISC), now the plugin icon and the mark at the top of the panel.
- README rewritten: shortcuts, queue, hidden panel, what is left out, privacy and troubleshooting. Cover and screenshots updated.

## 1.25.17

- Up next: a play button on each waiting reply reads it now. Replies held for over 30 minutes are marked Waiting for you, and Skip is hidden when only those wait.

## 1.25.16

- Replies that arrive while the panel is hidden now wait in Up next and play when it shows again, instead of going only to History. A read that was cut short goes on from its next sentence. Replies that waited over 30 minutes play only when you pick them.
- Tables are mentioned with their number of rows instead of being read. Settings: Read tables aloud (off by default).
- Command output, stack traces, diffs, file lists and config are replaced by a short mention. Settings: Skip technical output (on by default).
- Secrets, long random strings and markdown clutter are never read.
- One status bar item that shows what AgentVoice is doing; the stop button appears only while reading.

## 1.25.15

- Auto-read pauses while the AgentVoice panel is hidden (sidebar collapsed or another sidebar tab). The reply being read finishes its sentence, the queue is cleared, and new replies go to History without being read. Your Auto-read choice is kept, and the status bar shows when it is paused.
- Settings: Keep reading when the sidebar is collapsed (off by default).
- Plugin icon redrawn on the Lucide bot icon with the Lucide speech waves (ISC). Cover and screenshots updated.

## 1.25.14

- Up next: replies waiting to be read are listed under the player with their workspace and a short preview, with Clear queue. The player bar gets a Skip button with a count badge (`Ctrl+Alt+Shift+.`, `Cmd+Option+Shift+.` on macOS).
- Settings: Say the workspace name before a reply from another workspace (on by default).

## 1.25.13

- New plugin icon: a friendly bot head that speaks. Cover and screenshots updated to match.
- The sidebar tab icon is the speaker again.

## 1.25.12

- Hotkeys for play or pause (`Ctrl+Alt+K`, `Cmd+Option+K` on macOS), stop (`Ctrl+Alt+Shift+K`), previous and next sentence (`Ctrl+Alt+,` and `Ctrl+Alt+.`) and read last reply (`Ctrl+Alt+Shift+R`). Stop and Read last reply moved off `Mod+Alt+X` and `Mod+Alt+R`, which Orca uses on macOS for Open Plugins and Rename worktree.
- In the panel: Space plays or pauses, Esc pauses (or closes a popup first), Left and Right go by sentence, J and K or Up and Down move between sentences, Enter reads from the one in focus. Esc is not a global hotkey, so terminals and editors keep it.
- Settings lists every shortcut, and buttons name theirs in their tooltips.
- A read is titled by its workspace, label or agent (Claude Code, Codex, OpenCode, Antigravity, Orca chat), never "AgentVoice", and the transcript header shows the title alone.

## 1.25.11

- New icon, cover image and five screenshots for the Orca plugin page.
- Rewritten README and a shorter plugin description.

## 1.25.5 to 1.25.10

- The progress bar follows the audio you actually hear, and moves smoothly.
- A quieter player bar.
- Play or pause, previous sentence and next sentence commands with shortcuts.
- Panel scrollbars follow the Orca theme.

## 1.25.0 to 1.25.4

- The panel is now an HTML panel: tab bar for Player, History and Settings, a round play button, and small popups for speed, volume and voice.
- One transcript view: the latest reply and what is being read share the same clickable sentence rows, and the view scrolls with the speech unless you scroll yourself.
- Start reading any saved reply from any sentence.
- A new reply replaces a paused read instead of waiting behind it.

## 1.24.6 to 1.24.13

- Kokoro and macOS system voices, alongside Piper and Edge.
- Real word highlighting from the voice's own timing (Edge word boundaries, Piper alignments).
- Sentence controls: previous, next, and click a sentence to jump to it.
- Favourite voices, live speed changes, voice preview.
- History privacy settings and a switch to read or skip links and IDs.
- "Prepare to uninstall" cleanup that removes the OpenCode add-on and AgentVoice's hooks safely.
- Separate Player, History and Settings pages.

## 1.24.0 to 1.24.5

- Local Piper voices: offline, downloaded once on first use.
- Gap-free playback and a redesigned sidebar panel.
- True 1x speed and a simpler speed menu.

## 1.4.0 to 1.10.0

- OpenCode support through a small bundled add-on.
- Queue that plays each reply in full, and streaming of long replies so reading starts quickly.
- Only-the-current-workspace filter.
- Read the last reply, the last prompt or the copied selection.
- Speed and volume changes apply to the reply that is already playing.

## 1.3.3

- First version: reads AI agent replies aloud in Orca with Microsoft Edge voices, from a sidebar panel with language, voice, speed and volume.
