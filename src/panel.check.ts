import { defineCheck } from 'orca/testing'

export default defineCheck({
  default: {
    settings: {
      enabled: true,
      voice: 'en-US-AndrewMultilingualNeural',
      rate: '-5%',
      volume: 100,
      muteBackground: true,
      opencodeIntegration: false,
      focusedWorkspaceOnly: false
    }
  },
  french: {
    settings: {
      enabled: true,
      voice: 'fr-FR-DeniseNeural',
      rate: '+5%',
      volume: 80,
      muteBackground: false,
      opencodeIntegration: false,
      focusedWorkspaceOnly: false
    }
  },
  paused: {
    settings: {
      enabled: false,
      voice: 'en-GB-RyanNeural',
      rate: '+25%',
      volume: 100,
      muteBackground: true,
      opencodeIntegration: false,
      focusedWorkspaceOnly: false
    }
  },
  downloading: {
    settings: {
      enabled: true,
      voice: 'piper:en_US-ryan-high',
      rate: '+32%',
      volume: 100,
      muteBackground: true,
      opencodeIntegration: false,
      focusedWorkspaceOnly: false
    },
    storage: {
      voiceActivity: {
        playback: { phase: 'loading', preview: 'Very good! When selecting a new voice I need to see a loading animation.' },
        setup: { phase: 'downloading', voice: 'piper:en_US-ryan-high', progress: 0.42 },
        requested: null,
        preparingVoice: null,
        platform: 'darwin'
      }
    },
    requests: {
      'voice.history': {
        entries: [
          { id: 'a', role: 'assistant', text: 'Posting of Vol. 2 pages is complete.', workspace: 'Work' },
          { id: 'b', role: 'assistant', text: '1.13.0 is installed with the loading indicators.', workspace: 'Scratch' }
        ]
      }
    }
  },
  speaking: {
    settings: {
      enabled: true,
      voice: 'en-US-AndrewMultilingualNeural',
      rate: '+32%',
      volume: 100,
      muteBackground: true,
      opencodeIntegration: false,
      focusedWorkspaceOnly: false
    },
    storage: {
      voiceActivity: {
        playback: { phase: 'playing', pid: 123, sentence: 2, sentences: 3, wordIndex: 3, lines: ['The changes are ready.', 'You can now jump to any sentence.', 'The player stays available on every page.'] },
        setup: { phase: 'idle' },
        requested: null,
        preparingVoice: null,
        platform: 'darwin'
      }
    }
  }
})
