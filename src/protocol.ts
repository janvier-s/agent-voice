/** One saved prompt or reply from automatic readback (`.voice-history.json`). */
export type HistoryEntry = {
  id: string
  role: 'user' | 'assistant'
  text: string
  source?: string
  sessionID?: string
  timestamp?: number
}

export type SpeakResult = { ok: boolean; message: string }

declare module 'orca' {
  interface PluginRequests {
    /** Plays the short sample line using the current voice, speed and volume. */
    'voice.test': { output: SpeakResult }
    /** Stops any readback that is playing right now. */
    'voice.stop': { output: { stopped: boolean; message: string } }
    /** Recent prompts and replies captured from automatic readback. */
    'voice.history': { output: { entries: HistoryEntry[] } }
    /** Replays one saved prompt or reply by its history id. */
    'voice.speakEntry': { input: { id: string }; output: SpeakResult }
    /** Reads the current clipboard selection aloud. */
    'voice.speakSelection': { output: SpeakResult }
    /** Reads the most recent saved prompt or reply for a role. */
    'voice.speakLast': { input: { role: 'user' | 'assistant' }; output: SpeakResult }
  }
}
