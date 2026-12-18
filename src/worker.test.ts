import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

test('toggles voice state, updates status bar, and syncs settings to .voice-state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-voice-test-'))
  try {
    const host = mockHost({
      settings: {
        enabled: true,
        voice: 'en-US-AndrewNeural',
        rate: '-10%',
        muteBackground: true,
        opencodeIntegration: false,
        focusedWorkspaceOnly: false,
        voiceDir: dir
      }
    })
    const worker = await mountWorker(main, { host })

    assert.equal(worker.refusals.length, 0)
    assert.ok(host.callsOf('statusBar.update').length >= 1)

    const offMsg = await worker.command('agent-voice.toggle')
    assert.equal(offMsg, 'AgentVoice OFF')
    assert.equal(main.readVoiceState(dir).enabled, false)

    const onMsg = await worker.command('agent-voice.toggle')
    assert.equal(onMsg, 'AgentVoice ON (en-US-AndrewNeural @ -10%)')
    assert.equal(main.readVoiceState(dir).enabled, true)

    const stopMsg = await worker.command('agent-voice.stop')
    assert.equal(stopMsg, 'No active voice playback.')

    assert.equal(worker.refusals.length, 0)
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('defaults the voice folder to the scripts bundled with the plugin', () => {
  assert.equal(basename(main.BUNDLED_VOICE_DIR), 'voice')
  assert.ok(existsSync(join(main.BUNDLED_VOICE_DIR, 'speak_response.py')))
  assert.ok(existsSync(join(main.BUNDLED_VOICE_DIR, 'voice.py')))
  assert.ok(existsSync(join(main.BUNDLED_VOICE_DIR, '..', 'opencode', 'agent-voice.js')))
})

test('worker state patches share the Python lock and preserve the latest reply hash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-voice-state-lock-'))
  try {
    const initial = main.readVoiceState(dir)
    await main.writeVoiceState(dir, { ...initial, last_hash: 'keep-me' })
    copyFileSync(join(main.BUNDLED_VOICE_DIR, 'speak_response.py'), join(dir, 'speak_response.py'))
    await main.writeVoiceState(dir, {
      ...initial,
      enabled: false,
      opencode_integration: false,
      last_hash: 'stale-hash'
    })
    const saved = main.readVoiceState(dir)
    assert.equal(saved.enabled, false)
    assert.equal(saved.opencode_integration, false)
    assert.equal(saved.last_hash, 'keep-me')
    assert.equal(main.toggleVoiceState(dir, 'enabled').enabled, true)
    const toggledBack = main.toggleVoiceState(dir, 'enabled')
    assert.equal(toggledBack.enabled, false)
    assert.equal(toggledBack.last_hash, 'keep-me')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('syncs the focused workspace ID and path through Orca workspace APIs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-voice-focus-'))
  try {
    const host = mockHost({
      settings: {
        enabled: true,
        voice: 'en-US-AndrewMultilingualNeural',
        rate: '-10%',
        muteBackground: true,
        opencodeIntegration: false,
        focusedWorkspaceOnly: true,
        voiceDir: dir
      },
      results: {
        'workspace.readContext': {
          workspaceId: 'workspace-1',
          branch: 'main',
          displayName: 'Scratch',
          terminals: []
        },
        'workspace.list': {
          workspaces: [{
            id: 'workspace-1',
            kind: 'worktree',
            name: 'Scratch',
            project: null,
            projectId: null,
            path: '/work/scratch',
            branch: 'main',
            hostId: 'local'
          }],
          truncated: false
        }
      }
    })
    const worker = await mountWorker(main, { host })
    const focused = JSON.parse(readFileSync(main.focusedWorkspacePath(dir), 'utf8'))
    assert.equal(focused.workspaceId, 'workspace-1')
    assert.equal(focused.path, '/work/scratch')
    assert.equal(focused.hostId, 'local')
    assert.equal(focused.displayName, 'Scratch')
    assert.equal(worker.refusals.length, 0)
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reads captured history entries and ignores malformed files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-voice-history-'))
  try {
    assert.deepEqual(main.readHistory(dir), [])
    const entry = { id: 'entry-1', role: 'user', text: 'A prompt', source: 'opencode' }
    const reply = { id: 'entry-2', role: 'assistant', text: 'A reply', source: 'opencode' }
    writeFileSync(main.historyPath(dir), JSON.stringify({
      version: 1,
      entries: [entry, reply, { id: 'bad', role: 'other', text: 'skip' }]
    }), 'utf8')
    assert.deepEqual(main.readHistory(dir), [entry, reply])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migrates a removed saved speed to the default and updates settings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-voice-rate-'))
  try {
    const host = mockHost({
      settings: {
        enabled: true,
        voice: 'en-US-AndrewMultilingualNeural',
        rate: '+32%',
        volume: 100,
        muteBackground: true,
        opencodeIntegration: false,
        focusedWorkspaceOnly: false,
        voiceDir: dir
      }
    })
    const worker = await mountWorker(main, { host })
    assert.equal(main.readVoiceState(dir).rate, '-10%')
    const rateWrites = host.calls.filter(
      (call) => call.method === 'settings.set' && (call.params as { key?: string })?.key === 'rate'
    )
    assert.deepEqual(rateWrites.map((call) => (call.params as { value?: string }).value), ['-10%'])
    assert.equal(worker.refusals.length, 0)
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('syncs bundled voice scripts into a custom voice folder without touching state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-voice-scripts-'))
  try {
    writeFileSync(join(dir, '.voice-state'), '{"enabled":true}', 'utf8')
    main.syncVoiceScripts(dir)
    for (const name of ['speak_response.py', 'voice.py', 'voice_sample.py']) {
      assert.equal(
        readFileSync(join(dir, name), 'utf8'),
        readFileSync(join(main.BUNDLED_VOICE_DIR, name), 'utf8')
      )
    }
    assert.equal(readFileSync(join(dir, '.voice-state'), 'utf8'), '{"enabled":true}')
    main.syncVoiceScripts(main.BUNDLED_VOICE_DIR)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('installs and updates the OpenCode plugin without rewriting it when disabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-voice-opencode-install-'))
  try {
    const voiceDir = join(dir, 'voice')
    const pluginsDir = join(dir, 'config', 'opencode', 'plugins')
    const installed = await main.syncOpenCodeIntegration(voiceDir, true, pluginsDir)
    assert.equal(installed.installed, true)
    assert.equal(installed.enabled, true)
    assert.ok(readFileSync(installed.pluginPath, 'utf8').includes('createOpenCode2Handler'))
    assert.deepEqual(JSON.parse(readFileSync(installed.configPath, 'utf8')), {
      enabled: true,
      voiceDir
    })

    const before = readFileSync(installed.configPath, 'utf8')
    const disabled = await main.syncOpenCodeIntegration(join(dir, 'other-voice'), false, pluginsDir)
    assert.equal(disabled.installed, true)
    assert.equal(disabled.enabled, false)
    assert.equal(readFileSync(installed.configPath, 'utf8'), before)
    assert.equal(main.openCodePluginsDir({ AGENT_VOICE_OPENCODE_CONFIG_DIR: join(dir, 'custom') }),
      join(dir, 'custom', 'plugins'))
    assert.equal(main.openCodePluginsDir({ OPENCODE_CONFIG_DIR: join(dir, 'standard') }),
      join(dir, 'standard', 'plugins'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
