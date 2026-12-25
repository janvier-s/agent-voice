import type { PiperCatalogVoice } from './piper-catalog.ts'

/** One saved prompt or reply from automatic readback (`.voice-history.json`). */
export type HistoryEntry = {
  id: string
  role: 'user' | 'assistant'
  text: string
  source?: string
  sessionID?: string
  timestamp?: number
  /** Folder the agent ran in. */
  cwd?: string
  /** Orca workspace name for `cwd`, added by the worker. */
  workspace?: string
}

export type SpeakResult = { ok: boolean; message: string }

/** A reply waiting its turn behind the current read. */
export type QueuedReply = {
  id: string
  /** Orca workspace name (or folder name) the reply came from. */
  workspace?: string
  /** Agent that wrote it, e.g. `claude`, `codex`. */
  agent?: string
  /** Start of the spoken text; empty while Save history is off. */
  preview: string
  /**
   * Arrived during quiet mode, or waited more than 30 minutes for a hidden panel: it stays
   * listed but never starts by itself.
   * `voice.playQueued` plays it.
   */
  held?: boolean
}

/** Progress published by the Python side (`.voice-status.json`, `.voice-setup.json`). */
export type PlaybackStatus = {
  phase: 'idle' | 'loading' | 'playing'
  source?: string
  voice?: string
  preview?: string
  lines?: string[]
  /**
   * Word being heard in `lines[sentence - 1]`, zero based, as an index into that line's
   * whitespace-separated words. It comes from the engine's real word boundaries (Edge word
   * boundary events, Piper phoneme alignments) matched against the audio ffplay has actually
   * played, and is published at most every 0.12 s, only moving forward within a sentence.
   * Absent when the engine gives no real timing (Kokoro, system voices, Piper without
   * alignments) or the transcript is private: show a quiet sentence cue instead.
   */
  wordIndex?: number
  pid?: number
  sentence?: number
  /** Known once every sentence has been produced. */
  sentences?: number | null
  /** `sentences` is an estimate until synthesis has finished. */
  estimated?: boolean
  paused?: boolean
  /** History entry being read, when the read came from the history list or "last" buttons. */
  entry?: string | null
  /** Label given to `voice.speakText`, e.g. a verse reference. */
  label?: string
  /** Workspace (or folder) name an automatic reply came from. */
  workspace?: string
  /**
   * Milliseconds of the current sentence (`lines[sentence - 1]`) actually heard, from the PCM
   * ffplay has played, at 1x audio time. Never decreases within a sentence; restarts at the
   * new sentence's heard position after a seek or sentence change; frozen while paused.
   */
  positionMs?: number
  /** Length of the current sentence's audio in milliseconds at 1x audio time. */
  sentenceMs?: number
  /** Speed multiplier the player applies (1 for 1x), so wall time = audio time / tempo. */
  tempo?: number
  /** Epoch milliseconds when `positionMs` and `elapsedMs` were measured (while paused: the moment of pausing). */
  measuredAt?: number
  /** Milliseconds of the whole read heard so far at 1x audio time (earlier sentences plus `positionMs`). */
  elapsedMs?: number
  /** Audio length of the whole read at 1x audio time; absent until every sentence has been made. */
  durationMs?: number
  /** Replies waiting their turn, oldest first (at most 8); also set while idle. */
  queue?: QueuedReply[]
  /** `queue.length`. */
  queued?: number
}
export type SetupStatus = {
  phase: 'idle' | 'installing' | 'downloading' | 'ready' | 'error'
  voice?: string
  /** 0 to 1 while downloading. */
  progress?: number
  message?: string
}
export type VoiceStatus = { playback: PlaybackStatus; setup: SetupStatus }

/** Storage key the worker publishes recent history under (`{ entries }`), whenever it changes. */
export const HISTORY_KEY = 'voiceHistory'

/** One workspace's voice. */
export type WorkspaceVoice = {
  /** Workspace folder; its key in `voice.setWorkspaceVoice`. */
  path: string
  name: string
  /** Voice id, or empty for the main voice. */
  voice: string
  /** Picked automatically, not by the user. */
  auto: boolean
}
export type QuietMode = '30' | '60' | 'on' | 'off'
export type ExtraVoice = {
  id: string
  label: string
  lang: string
  engine: 'kokoro' | 'neutts' | 'system' | 'piper'
  languageLabel?: string
  quality?: string
  sizeBytes?: number
  modelCardUrl?: string
}

/** Storage key the worker publishes `Activity` under; panels read it as a `storage` atom. */
export const ACTIVITY_KEY = 'voiceActivity'
/** Everything the panel's loading indicators need, kept current by the worker. */
export type Activity = VoiceStatus & {
  /** A read was asked for and has not started loading yet; `entry` is the history id, if any. */
  requested: { entry: string | null } | null
  /** A local voice was picked and its setup has not reported yet. */
  preparingVoice: string | null
  /** `process.platform` of the worker, e.g. `darwin`, `linux`, `win32`. */
  platform: string
  /** The AgentVoice panel is showing (its heartbeat is current). */
  panelVisible?: boolean
  /** Automatic reading is on right now: Auto-read on, and the panel showing or Keep reading when the sidebar is collapsed on. */
  autoReadActive?: boolean
  /** Quiet mode for calls: when it ends (epoch milliseconds), -1 until turned off, 0 when off. */
  quietUntil?: number
  /** Known workspaces and their voices, while A different voice for each workspace is on. */
  workspaceVoices?: WorkspaceVoice[]
  extraVoices?: ExtraVoice[]
  /** Voices disabled in the Settings voice library. */
  disabledVoices?: string[]
}

declare module 'orca' {
  interface PluginRequests {
    'voice.seek': { input: { pid: number; sentence: number }; output: SpeakResult }
    'voice.previous': { output: SpeakResult }
    /** Ends the current read (playing or paused); the next queued reply starts. */
    'voice.skip': { output: SpeakResult }
    /** Reads one entry of `PlaybackStatus.queue` (held or not) now, ending the current read. */
    'voice.playQueued': { input: { id: string }; output: SpeakResult }
    /** Drops the replies waiting in the queue; the current read goes on. */
    'voice.clearQueue': { output: SpeakResult }
    /**
     * Quiet mode for calls, for 30 or 60 minutes, until turned off, or off. Starting it ends the
     * current read; automatic replies wait in the queue as `held` and stay held afterwards.
     */
    'voice.quiet': { input: { mode: QuietMode }; output: SpeakResult }
    /** Saves the voice of one entry of `Activity.workspaceVoices`: `auto`, `main` or a voice id. */
    'voice.setWorkspaceVoice': { input: { path: string; voice: string }; output: SpeakResult }
    /** Search the official Piper model registry. */
    'voice.piperCatalog': { input: { query: string }; output: { ok: boolean; message?: string; voices: PiperCatalogVoice[] } }
    /** Add a Piper model from the official catalog to the voice library. */
    'voice.addPiperVoice': { input: { id: string }; output: SpeakResult }
    /** Enable or disable a voice everywhere, including workspace-specific assignments. */
    'voice.setVoiceEnabled': { input: { id: string; enabled: boolean }; output: SpeakResult }
    'voice.next': { output: SpeakResult }
    /**
     * Panel heartbeat: visible true on load and every 2 s, visible false on pagehide (best
     * effort). Automatic reading pauses while the panel is hidden, unless readWhenSidebarHidden.
     */
    'voice.panelVisible': { input: { visible: boolean }; output: { ok: boolean } }
    'voice.prepareUninstall': { input: { confirm: true }; output: SpeakResult }
    'voice.clearHistory': { output: SpeakResult }
    /** Plays the short sample line using the current voice, speed and volume. */
    'voice.test': { output: SpeakResult }
    /** Stops any readback that is playing right now. */
    'voice.stop': { output: { stopped: boolean; message: string } }
    /** Recent prompts and replies captured from automatic readback. */
    'voice.history': { output: { entries: HistoryEntry[] } }
    /** Replays one saved prompt or reply by its history id. */
    /**
     * `startSentence` is 1-based (default 1; below 1 reads as 1, past the end as the last
     * sentence). `PlaybackStatus.lines` is still the full list and `sentence` the absolute index.
     */
    'voice.speakEntry': { input: { id: string; startSentence?: number }; output: SpeakResult }
    /** Opens the Orca workspace that produced a saved agent reply. */
    'voice.openEntry': { input: { id: string }; output: SpeakResult }
    /**
     * The sentence rows a read of history entry `id` would publish as `PlaybackStatus.lines`
     * (same cleanup, Read links and IDs setting and split). No audio, no state change.
     * Unknown id or nothing speakable: ok false and no lines.
     */
    'voice.transcript': { input: { id: string }; output: { ok: boolean; message: string; lines: string[] } }
    /**
     * Reads clean text through the normal player (voice, speed, pause, sentence seeking and
     * transcript lines). No spoken-text cleanup, works with Save history off, never added to
     * History. `label` (80 characters at most) is published as `PlaybackStatus.label`.
     */
    'voice.speakText': { input: { text: string; label?: string }; output: SpeakResult }
    /** Reads the current clipboard selection aloud; `toggleCurrent` toggles a matching quick read. */
    'voice.speakSelection': { input: { toggleCurrent?: boolean }; output: SpeakResult }
    /** What playback and Piper setup are doing right now, for loading indicators. */
    'voice.status': { output: VoiceStatus }
    /** Pauses what is playing, keeping its exact position. */
    'voice.pause': { output: SpeakResult }
    /** Resumes paused playback. */
    'voice.resume': { output: SpeakResult }
    /** Reads the most recent saved prompt or reply for a role. */
    'voice.speakLast': {
      input: { role: 'user' | 'assistant'; workspaceOnly?: boolean; toggleCurrent?: boolean }
      output: SpeakResult
    }
  }
}
