export {}

declare module 'orca' {
  interface PluginRequests {
    /** Plays the short sample line using the current voice, speed and volume. */
    'voice.test': { output: { ok: boolean; message: string } }
    /** Stops any readback that is playing right now. */
    'voice.stop': { output: { stopped: boolean; message: string } }
  }
}
