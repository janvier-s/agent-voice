import { defineCheck } from 'orca/testing'

export default defineCheck({
  default: {
    settings: {
      enabled: true,
      voice: 'en-US-AndrewMultilingualNeural',
      rate: '-10%',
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
      rate: '+0%',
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
  }
})
