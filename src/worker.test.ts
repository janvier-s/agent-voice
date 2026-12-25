import { spawnSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, unlinkSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { assert, mockHost, mountWorker as orcaMount, test as orcaTest } from 'orca/testing'
import { voiceGender, voiceLang } from './voices'
import * as main from './worker'

// A failed assertion skips a test's own deactivate(), and a live worker keeps its timers and
// watchers running, so the file would hang until the runner times out. Deactivate leftovers.
type Mounted = Awaited<ReturnType<typeof orcaMount>>
const mounted = new Set<Mounted>()
const mountWorker = async (...args: Parameters<typeof orcaMount>): Promise<Mounted> => {
  const worker = await orcaMount(...args)
  const deactivate = worker.deactivate.bind(worker)
  worker.deactivate = async () => { mounted.delete(worker); await deactivate() }
  mounted.add(worker)
  return worker
}
const test = (name: string, fn: () => Promise<void> | void) => orcaTest(name, async () => {
  try {
    await fn()
  } finally {
    for (const worker of [...mounted]) await worker.deactivate().catch(() => {})
  }
})

test('toggles voice state, updates status bar, and syncs settings to .voice-state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-voice-test-'))
  try {
    const host = mockHost({
      settings: {
        enabled: true,
        voice: 'en-US-AndrewNeural',
        rate: '-5%',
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
    assert.equal(onMsg, 'AgentVoice ON (Andrew at 0.95x)')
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
    main.syncVoiceScripts(dir)
    writeFileSync(main.statePath(dir), JSON.stringify({ ...main.DEFAULT_STATE, last_hash: 'keep-me' }), 'utf8')
    await main.writeVoiceState(dir, { enabled: false, opencode_integration: false, last_hash: 'stale-hash' } as never)
    const saved = main.readVoiceState(dir)
    assert.equal(saved.enabled, false)
    assert.equal(saved.opencode_integration, false)
    assert.equal(saved.last_hash, 'keep-me')
    assert.equal((await main.toggleVoiceState(dir, 'enabled')).enabled, true)
    const toggledBack = await main.toggleVoiceState(dir, 'enabled')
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
        rate: '-5%',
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

test('hides harness notices from history and names entries by workspace', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-voice-history-'))
  try {
    const notice = { id: 'n', role: 'user', text: '<background-result kind="shell" id="sh_1" state="completed">', source: 'opencode' }
    const reply = { id: 'r', role: 'assistant', text: 'Posted.', source: 'opencode' }
    writeFileSync(main.historyPath(dir), JSON.stringify([notice, reply]), 'utf8')
    assert.deepEqual(main.readHistory(dir), [reply])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  const spaces = [
    { path: '/Users/me/Work', name: 'Work' },
    { path: '/Users/me/Work/00-09-system/02-scratch', name: 'Scratch' }
  ]
  assert.equal(main.workspaceName('/Users/me/Work/00-09-system/02-scratch/a', spaces), 'Scratch')
  assert.equal(main.workspaceName('/Users/me/Work/10-19-websites', spaces), 'Work')
  assert.equal(main.workspaceName('/Users/me/Workshop/x', spaces), 'x')
  assert.equal(main.workspaceName('', spaces), '')
})

test('migrates a removed saved speed to the default and updates settings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-voice-rate-'))
  try {
    const host = mockHost({
      settings: {
        enabled: true,
        voice: 'en-US-AndrewMultilingualNeural',
        rate: '+104%',
        volume: 100,
        muteBackground: true,
        opencodeIntegration: false,
        focusedWorkspaceOnly: false,
        voiceDir: dir
      }
    })
    const worker = await mountWorker(main, { host })
    assert.equal(main.readVoiceState(dir).rate, '-5%')
    const rateWrites = host.calls.filter(
      (call) => call.method === 'settings.set' && (call.params as { key?: string })?.key === 'rate'
    )
    assert.deepEqual(rateWrites.map((call) => (call.params as { value?: string }).value), ['-5%'])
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
    for (const name of ['speak_response.py', 'store.py', 'transcripts.py', 'player.py', 'voice.py']) {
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
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'agent-voice-opencode-install-'))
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

test('OpenCode integration defaults off on activation and removes managed files when toggled off', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'agent-voice-opencode-optin-'))
  const previousEnv = process.env.AGENT_VOICE_OPENCODE_CONFIG_DIR
  const ocConfig = join(dir, 'opencode')
  const voiceDir = join(dir, 'voice')
  process.env.AGENT_VOICE_OPENCODE_CONFIG_DIR = ocConfig
  const host = mockHost({
    settings: { voiceDir, voice: 'system:Fixture', focusedWorkspaceOnly: false }
  })
  const until = async (check: () => boolean) => { for (let i = 0; i < 80 && !check(); i++) await sleep(50) }
  try {
    const worker = await mountWorker(main, { host })
    assert.equal(main.DEFAULT_STATE.opencode_integration, false)
    assert.equal(existsSync(join(ocConfig, 'plugins', 'agent-voice.js')), false)

    spawnSync('python3', [join(voiceDir, 'speak_response.py'), '--write-state'], { input: JSON.stringify({ opencode_integration: true }) })
    await until(() => existsSync(join(ocConfig, 'plugins', 'agent-voice.js')))
    assert.equal(existsSync(join(ocConfig, 'plugins', 'agent-voice.js')), true)
    assert.equal(existsSync(join(ocConfig, 'plugins', 'agent-voice.config.json')), true)

    spawnSync('python3', [join(voiceDir, 'speak_response.py'), '--write-state'], { input: JSON.stringify({ opencode_integration: false }) })
    await until(() => !existsSync(join(ocConfig, 'plugins', 'agent-voice.js')))
    assert.equal(existsSync(join(ocConfig, 'plugins', 'agent-voice.js')), false)
    assert.equal(existsSync(join(ocConfig, 'plugins', 'agent-voice.config.json')), false)
    await worker.deactivate()
  } finally {
    if (previousEnv === undefined) delete process.env.AGENT_VOICE_OPENCODE_CONFIG_DIR
    else process.env.AGENT_VOICE_OPENCODE_CONFIG_DIR = previousEnv
    rmSync(dir, { recursive: true, force: true })
  }
})

function stateDir(prefix: string, state?: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  if (state) writeFileSync(join(dir, '.voice-state'), JSON.stringify(state), 'utf8')
  return dir
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

/** Records the mode of every Python call of the worker. Calls that install or load an engine only get recorded. */
function recordPython(voiceDir: string): () => string[] {
  const bin = join(voiceDir, '.venv', 'bin')
  mkdirSync(bin, { recursive: true })
  const calls = join(voiceDir, 'python.calls')
  writeFileSync(join(bin, 'python'), [
    '#!/bin/sh',
    `echo "$3 $4" >> '${calls}'`,
    'case "$3" in --prepare*|--warm-neutts|--stop-neutts-daemon) exit 0;; esac',
    'exec python3 "$@"'
  ].join('\n'), { mode: 0o755 })
  return () => existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean) : []
}

test('starting the plugin installs, downloads and loads nothing until the user changes something', async () => {
  const dir = stateDir('agent-voice-activation-', {
    ...main.DEFAULT_STATE, focused_workspace_only: false, workspace_voices: true, keep_neutts_warm: true
  })
  try {
    const space = (name: string) => ({ id: `id-${name}`, kind: 'worktree', name, project: null, projectId: null, path: `/w/${name}`, branch: 'main', hostId: 'local' })
    writeFileSync(join(dir, '.voice-history.json'), JSON.stringify([
      { id: '1', role: 'assistant', text: 'Done.', cwd: '/w/web' }, { id: '2', role: 'assistant', text: 'Done.', cwd: '/w/api' }
    ]), 'utf8')
    const calls = recordPython(dir)
    const setups = () => calls().filter((call) => /^--(prepare|warm)/.test(call))
    const until = async (check: () => boolean) => { for (let i = 0; i < 100 && !check(); i++) await sleep(50) }
    const host = mockHost({
      settings: { voiceDir: dir },
      results: {
        'workspace.readContext': { workspaceId: 'id-api', branch: 'main', displayName: 'api', terminals: [] },
        'workspace.list': { workspaces: [space('web'), space('api')], truncated: false }
      }
    })
    const worker = await mountWorker(main, { host })
    await until(() => calls().some((call) => call.startsWith('--sync-workspaces')) && calls().includes('--voices'))
    await sleep(500)
    assert.ok(calls().some((call) => call.startsWith('--sync-workspaces')))
    assert.equal(main.readVoiceState(dir).voice, 'neutts:mike') // a local voice, not downloaded
    assert.deepEqual(setups(), [])

    const write = (patch: object) => spawnSync('python3', [join(dir, 'speak_response.py'), '--write-state'], { input: JSON.stringify(patch) })
    write({ voice: 'neutts:amelia', workspace_voices: false })
    await until(() => setups().length > 0)
    assert.deepEqual(setups(), ['--prepare'])
    write({ keep_neutts_warm: false })
    await until(() => calls().includes('--stop-neutts-daemon'))
    write({ keep_neutts_warm: true })
    await until(() => setups().includes('--warm-neutts'))
    assert.deepEqual(setups(), ['--prepare', '--warm-neutts'])
    const stops = () => calls().filter((call) => call === '--stop-neutts-daemon').length
    assert.equal(stops(), 1)
    await worker.deactivate()
    await until(() => stops() === 2) // the helper does not outlive the plugin
    assert.equal(stops(), 2)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('missing workspace voices download after a settings change, not at startup', async () => {
  const dir = stateDir('agent-voice-missing-', { ...main.DEFAULT_STATE, focused_workspace_only: false, workspace_voices: true })
  try {
    const space = (name: string) => ({ id: `id-${name}`, kind: 'worktree', name, project: null, projectId: null, path: `/w/${name}`, branch: 'main', hostId: 'local' })
    writeFileSync(join(dir, '.voice-history.json'), JSON.stringify([
      { id: '1', role: 'assistant', text: 'Done.', cwd: '/w/web' }, { id: '2', role: 'assistant', text: 'Done.', cwd: '/w/api' }
    ]), 'utf8')
    const calls = recordPython(dir)
    const downloads = () => calls().filter((call) => call.startsWith('--prepare-voice '))
    const until = async (check: () => boolean) => { for (let i = 0; i < 100 && !check(); i++) await sleep(50) }
    const host = mockHost({
      settings: { voiceDir: dir },
      results: {
        'workspace.readContext': { workspaceId: 'id-api', branch: 'main', displayName: 'api', terminals: [] },
        'workspace.list': { workspaces: [space('web'), space('api')], truncated: false }
      }
    })
    const worker = await mountWorker(main, { host })
    await until(() => calls().some((call) => call.startsWith('--sync-workspaces')) && calls().includes('--voices'))
    await sleep(500)
    assert.deepEqual(downloads(), [])
    spawnSync('python3', [join(dir, 'speak_response.py'), '--write-state'], { input: JSON.stringify({ volume: 80 }) })
    await until(() => downloads().length > 0)
    assert.equal(downloads().length, 1)
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('OpenCode files left by a setting turned off while the plugin was not running are removed, others kept', async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'agent-voice-opencode-left-'))
  const previousEnv = process.env.AGENT_VOICE_OPENCODE_CONFIG_DIR
  process.env.AGENT_VOICE_OPENCODE_CONFIG_DIR = root
  try {
    const voiceDir = join(root, 'voice')
    const script = join(root, 'plugins', 'agent-voice.js')
    const start = async () => {
      const host = mockHost({ settings: { voiceDir, voice: 'system:Fixture', focusedWorkspaceOnly: false } })
      await (await mountWorker(main, { host })).deactivate()
    }
    main.syncVoiceScripts(voiceDir)
    main.syncOpenCodeIntegration(voiceDir, true)
    writeFileSync(join(root, 'plugins', 'other.js'), 'keep')
    await start()
    assert.equal(existsSync(script), false)
    assert.equal(existsSync(join(root, 'plugins', 'agent-voice.config.json')), false)
    assert.equal(readFileSync(join(root, 'plugins', 'other.js'), 'utf8'), 'keep')
    writeFileSync(script, 'someone else wrote this')
    await start()
    assert.equal(readFileSync(script, 'utf8'), 'someone else wrote this')
  } finally {
    if (previousEnv === undefined) delete process.env.AGENT_VOICE_OPENCODE_CONFIG_DIR
    else process.env.AGENT_VOICE_OPENCODE_CONFIG_DIR = previousEnv
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('the Python scripts and the worker share the defaults and the NeuTTS voices', () => {
  const code = 'import json, store, local_voices as v; print(json.dumps([store.DEFAULT_STATE, [[s, x[1], x[3]] for s, x in v.NEUTTS_MAP.items()]]))'
  const result = spawnSync('python3', ['-B', '-c', code], { cwd: main.BUNDLED_VOICE_DIR, encoding: 'utf8' })
  const [defaults, voices] = JSON.parse(result.stdout) as [Record<string, unknown>, [string, string, string][]]
  assert.deepEqual(defaults, { ...main.DEFAULT_STATE })
  assert.equal(voices.length, 33)
  for (const [speaker, lang, gender] of voices) {
    assert.equal(voiceLang(`neutts:${speaker}`), lang)
    assert.equal(voiceGender(`neutts:${speaker}`), gender)
  }
})

test('on startup an existing .voice-state wins over stale Orca settings', async () => {
  const dir = stateDir('agent-voice-startup-', { ...main.DEFAULT_STATE, opencode_integration: false, voice: 'fr-FR-DeniseNeural', volume: 40 })
  try {
    const host = mockHost({ settings: { voice: 'en-US-AndrewNeural', volume: 100, opencodeIntegration: false, focusedWorkspaceOnly: false, voiceDir: dir } })
    const worker = await mountWorker(main, { host })
    assert.equal(host.data().settings.voice, 'fr-FR-DeniseNeural')
    assert.equal(host.data().settings.volume, 40)
    assert.equal(main.readVoiceState(dir).voice, 'fr-FR-DeniseNeural')
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('voice.py CLI changes reach Orca settings and the status bar', async () => {
  const dir = stateDir('agent-voice-cli-', { ...main.DEFAULT_STATE, voice: 'system:Fixture', opencode_integration: false, focused_workspace_only: false })
  try {
    const host = mockHost({ settings: { opencodeIntegration: false, focusedWorkspaceOnly: false, voiceDir: dir } })
    const worker = await mountWorker(main, { host })
    const bars = host.callsOf('statusBar.update').length
    const cli = spawnSync('python3', [join(dir, 'voice.py'), 'voice', 'de-DE-KatjaNeural'], { encoding: 'utf8' })
    assert.equal(cli.status, 0)
    for (let i = 0; i < 40 && host.data().settings.voice !== 'de-DE-KatjaNeural'; i++) await sleep(50)
    assert.equal(host.data().settings.voice, 'de-DE-KatjaNeural')

    await worker.command('agent-voice.toggle')
    assert.equal(host.data().settings.enabled, false)
    assert.ok(host.callsOf('statusBar.update').length > bars)
    assert.equal(main.readVoiceState(dir).voice, 'de-DE-KatjaNeural')
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pause and resume reach the playing worker, and activity reports the platform', async () => {
  const dir = stateDir('agent-voice-pause-', { ...main.DEFAULT_STATE, voice: 'system:Fixture', opencode_integration: false, focused_workspace_only: false })
  try {
    const host = mockHost({ settings: { opencodeIntegration: false, focusedWorkspaceOnly: false, voiceDir: dir } })
    const worker = await mountWorker(main, { host })
    assert.equal((await worker.request('voice.pause')).ok, false)
    writeFileSync(join(dir, '.voice-status.json'), JSON.stringify({ phase: 'playing', pid: process.pid, sentence: 1, sentences: 3 }), 'utf8')
    assert.equal((await worker.request('voice.seek', { pid: process.pid + 1, sentence: 2 })).ok, false)
    assert.equal((await worker.request('voice.seek', { pid: process.pid, sentence: 4 })).ok, false)
    assert.equal((await worker.request('voice.seek', { pid: process.pid, sentence: 3 })).ok, true)
    assert.equal(readFileSync(join(dir, `.voice-seek-${process.pid}`), 'utf8'), '3')
    const paused = await worker.request('voice.pause')
    assert.equal(paused.ok, true)
    assert.equal(readFileSync(join(dir, '.voice-pause'), 'utf8').trim(), String(process.pid))
    assert.equal((await worker.request('voice.resume')).ok, true)
    assert.equal(existsSync(join(dir, '.voice-pause')), false)
    for (let i = 0; i < 20 && !host.data().storage.voiceActivity; i++) await sleep(50)
    assert.equal((host.data().storage.voiceActivity as { platform: string }).platform, process.platform)
    const extras = () => (host.data().storage.voiceActivity as { extraVoices?: { id: string }[] }).extraVoices
    for (let i = 0; i < 80 && !extras()?.length; i++) await sleep(50)
    assert.ok(extras()?.some(v => v.id === 'kokoro:af_heart'))
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('publishes history to the panel whenever the file changes', async () => {
  const dir = stateDir('agent-voice-hist-', { ...main.DEFAULT_STATE, voice: 'system:Fixture', opencode_integration: false, focused_workspace_only: false })
  try {
    const host = mockHost({
      settings: { opencodeIntegration: false, focusedWorkspaceOnly: false, voiceDir: dir },
      results: {
        'workspace.list': {
          workspaces: [{ id: 'w1', kind: 'worktree', name: 'Scratch', project: null, projectId: null, path: dir, branch: 'main', hostId: 'local' }],
          truncated: false
        },
        'agents.list': {
          agents: [
            { terminalId: 't1', title: 'Running', agent: 'claude', state: 'working', stateStartedAt: 1, sessionId: 'running-session' },
            { terminalId: 't2', title: 'Idle', agent: 'claude', state: 'done', stateStartedAt: 1, sessionId: 'idle-session' },
            { terminalId: null, title: 'Chat', agent: 'claude', state: 'done', stateStartedAt: 1, sessionId: 'chat-session' }
          ]
        },
        'workspace.open': { opened: true }
      }
    })
    const worker = await mountWorker(main, { host })
    const reply = { id: 'r1', role: 'assistant', text: 'Fresh reply.', cwd: dir, sessionID: 'running-session' }
    const closedReply = { id: 'r2', role: 'assistant', text: 'Reply from a closed agent.', cwd: dir, sessionID: 'closed-session' }
    writeFileSync(main.historyPath(dir), JSON.stringify([reply, closedReply]), 'utf8')
    const entries = () => (host.data().storage.voiceHistory as { entries?: { id: string; workspace?: string }[] } | undefined)?.entries ?? []
    for (let i = 0; i < 60 && !entries().some((e) => e.id === 'r1'); i++) await sleep(100)
    assert.equal(entries().find((e) => e.id === 'r1')?.workspace, 'Scratch')
    assert.deepEqual(await worker.request('voice.openEntry', { id: 'r1' }), { ok: true, message: 'Opened Scratch.' })
    assert.deepEqual(host.callsOf('workspace.open').at(-1), { workspaceId: 'w1' })
    writeFileSync(main.historyPath(dir), JSON.stringify([reply, closedReply, { ...reply, id: 'r3', sessionID: 'idle-session' }, { ...reply, id: 'r4', sessionID: 'chat-session' }]), 'utf8')
    assert.deepEqual(await worker.request('voice.openEntry', { id: 'r3' }), { ok: true, message: 'Opened Scratch.' })
    assert.deepEqual(await worker.request('voice.openEntry', { id: 'r4' }), { ok: true, message: 'Opened Scratch.' })
    assert.deepEqual(await worker.request('voice.openEntry', { id: 'r2' }), { ok: false, message: 'That agent has finished, so there is nothing to open. Its reply stays in History.' })
    assert.equal(host.callsOf('workspace.open').length, 3)

    // A managed chat listed by `orca agent list` (by orcaSessionId or paneKey suffix) still opens even if absent from `agents.list`.
    assert.equal(main.matchesOrcaAgent({ orcaSessionId: 'ac6b5866-aa74-48b3-a59a-123605c2407f', paneKey: 'structured-agent-session-ac6b5866-aa74-48b3-a59a-123605c2407f:e3d6ea9c-718e-4b8d-aa97-4b5ca9c242f0' }, 'ac6b5866-aa74-48b3-a59a-123605c2407f'), true)
    assert.equal(main.matchesOrcaAgent({ orcaSessionId: 'ac6b5866-aa74-48b3-a59a-123605c2407f', paneKey: 'structured-agent-session-ac6b5866-aa74-48b3-a59a-123605c2407f:e3d6ea9c-718e-4b8d-aa97-4b5ca9c242f0' }, 'e3d6ea9c-718e-4b8d-aa97-4b5ca9c242f0'), true)
    assert.equal(main.matchesOrcaAgent({ orcaSessionId: 'ac6b5866-aa74-48b3-a59a-123605c2407f', paneKey: 'structured-agent-session-ac6b5866-aa74-48b3-a59a-123605c2407f:e3d6ea9c-718e-4b8d-aa97-4b5ca9c242f0' }, 'closed-session'), false)
    const fakeCli = join(dir, process.platform === 'win32' ? 'fake-orca.cmd' : 'fake-orca.sh')
    const cliPayload = JSON.stringify({
      ok: true,
      result: {
        agents: [{
          orcaSessionId: 'ac6b5866-aa74-48b3-a59a-123605c2407f',
          paneKey: 'structured-agent-session-ac6b5866-aa74-48b3-a59a-123605c2407f:e3d6ea9c-718e-4b8d-aa97-4b5ca9c242f0'
        }]
      }
    })
    writeFileSync(fakeCli, process.platform === 'win32' ? `@echo ${cliPayload}\r\n` : `#!/bin/sh\nprintf '%s\\n' '${cliPayload}'\n`, { mode: 0o755 })
    const prevCli = process.env.ORCA_CLI_COMMAND
    process.env.ORCA_CLI_COMMAND = fakeCli
    try {
      writeFileSync(main.historyPath(dir), JSON.stringify([
        reply, closedReply,
        { ...reply, id: 'r5', sessionID: 'ac6b5866-aa74-48b3-a59a-123605c2407f' },
        { ...reply, id: 'r6', sessionID: 'e3d6ea9c-718e-4b8d-aa97-4b5ca9c242f0' }
      ]), 'utf8')
      assert.deepEqual(await worker.request('voice.openEntry', { id: 'r5' }), { ok: true, message: 'Opened Scratch.' })
      assert.deepEqual(await worker.request('voice.openEntry', { id: 'r6' }), { ok: true, message: 'Opened Scratch.' })
      assert.deepEqual(await worker.request('voice.openEntry', { id: 'r2' }), { ok: false, message: 'That agent has finished, so there is nothing to open. Its reply stays in History.' })
    } finally {
      if (prevCli === undefined) delete process.env.ORCA_CLI_COMMAND
      else process.env.ORCA_CLI_COMMAND = prevCli
    }
    assert.equal(host.callsOf('workspace.open').length, 5)
    assert.equal((await worker.request('voice.openEntry', { id: 'missing' })).ok, false)
    assert.equal((await worker.request('voice.clearHistory')).ok, true)
    assert.deepEqual(entries(), [])
    assert.deepEqual(main.readHistory(dir), [])
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('names the deepest workspace that contains a folder', () => {
  const list = [
    { id: 'a', path: join(tmpdir(), 'a'), name: 'A' },
    { id: 'b', path: join(tmpdir(), 'a', 'b'), name: 'B' }
  ]
  assert.equal(main.workspaceName(join(tmpdir(), 'a', 'b', 'src'), list), 'B')
  assert.equal(main.workspaceFor(join(tmpdir(), 'a', 'b', 'src'), list)?.id, 'b')
  assert.equal(main.workspaceName(join(tmpdir(), 'a', 'x'), list), 'A')
  assert.equal(main.workspaceName(join(tmpdir(), 'ab'), list), 'ab')
})

test('keeps state outside the versioned install folder', () => {
  const orca = join(tmpdir(), 'orca-home')
  assert.equal(
    main.defaultVoiceDir(join(orca, 'plugins', 'janvier-s.agent-voice', 'abc123')),
    join(orca, 'plugins-data', 'janvier-s.agent-voice', 'voice')
  )
  assert.equal(main.defaultVoiceDir(join(tmpdir(), 'checkout', 'agent-voice')), main.BUNDLED_VOICE_DIR)
})

test('1x speed (+0%) is an allowed rate', () => {
  assert.equal(main.validValue('rate', '+0%'), '+0%')
})

test('voice and speed are named the way the panel names them', () => {
  assert.equal(main.voiceDisplayName('piper:en_US-hfc_male-medium'), 'HFC')
  assert.equal(main.voiceDisplayName('en-US-AndrewMultilingualNeural'), 'Andrew')
  assert.equal(main.voiceDisplayName('piper:xx_XX-someone-high'), 'someone')
  assert.equal(main.voiceDisplayName('en-GB-UnknownNeural'), 'Unknown')
  assert.equal(main.speedLabel('+32%'), '1.32x')
  assert.equal(main.speedLabel('+7%'), '+7%')
})

test('cleanup and startup preserve ambiguous OpenCode pairs', () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'agent-voice-ownership-'))
  try {
    for (const scenario of ['script', 'config', 'foreign', 'missing', 'hardlink', 'symlink', 'parent']) {
      const dir = join(root, scenario)
      const { pluginPath, configPath } = main.syncOpenCodeIntegration(root, true, dir)
      const target = join(root, scenario + '-target')
      if (scenario === 'script') writeFileSync(pluginPath, 'modified')
      if (scenario === 'config') writeFileSync(configPath, readFileSync(configPath, 'utf8') + ' ')
      if (scenario === 'foreign') writeFileSync(configPath, JSON.stringify({ enabled: true, voiceDir: target }, null, 2) + '\n')
      if (scenario === 'missing') unlinkSync(configPath)
      if (scenario === 'hardlink') linkSync(pluginPath, target)
      if (scenario === 'symlink') {
        renameSync(configPath, target)
        symlinkSync(target, configPath)
      }
      if (scenario === 'parent') {
        renameSync(dir, target)
        symlinkSync(target, dir, 'dir')
      }
      const snapshot = () => [pluginPath, configPath].map(path => existsSync(path) ? readFileSync(path, 'utf8') : null)
      const before = snapshot()
      assert.throws(() => main.syncOpenCodeIntegration(root, true, dir))
      assert.equal(main.removeOpenCodeIntegration(root, dir).ok, false, scenario)
      assert.deepEqual(snapshot(), before)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('confirmed uninstall cleanup persists both switches, stops playback and preserves custom data', async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'agent-voice-uninstall-'))
  const previous = process.env.AGENT_VOICE_OPENCODE_CONFIG_DIR
  process.env.AGENT_VOICE_OPENCODE_CONFIG_DIR = root
  try {
    const plugins = join(root, 'plugins')
    assert.equal(main.openCodePluginsDir(), plugins)
    const voiceDir = join(root, 'custom')
    const host = mockHost({ settings: {
      voiceDir, enabled: true, opencodeIntegration: true, voice: 'system:Fixture', focusedWorkspaceOnly: false
    } })
    const worker = await mountWorker(main, { host })
    try {
      const script = join(plugins, 'agent-voice.js')
      const config = join(plugins, 'agent-voice.config.json')
      const other = join(plugins, 'other.js')
      writeFileSync(other, 'keep')
      writeFileSync(main.historyPath(voiceDir), '[]')
      const denied = await worker.request('voice.prepareUninstall', { confirm: false } as never)
      assert.equal(denied.ok, false)
      assert.equal(main.readVoiceState(voiceDir).enabled, true)
      assert.ok(existsSync(script) && existsSync(config))
      const result = await worker.request('voice.prepareUninstall', { confirm: true })
      assert.equal(result.ok, true, result.message)
      assert.match(result.message, /Restart OpenCode/)
      await sleep(350)
      assert.equal(host.data().settings.enabled, false)
      assert.equal(host.data().settings.opencodeIntegration, false)
      assert.equal(host.data().settings.keepNeuttsWarm, false)
      assert.equal(main.readVoiceState(voiceDir).enabled, false)
      assert.equal(main.readVoiceState(voiceDir).opencode_integration, false)
      assert.ok(existsSync(join(voiceDir, '.voice-stop-generation')))
      assert.ok(!existsSync(script) && !existsSync(config))
      assert.equal(readFileSync(other, 'utf8'), 'keep')
      assert.equal(readFileSync(main.historyPath(voiceDir), 'utf8'), '[]')
      assert.equal((await worker.request('voice.prepareUninstall', { confirm: true })).ok, true)
      main.syncOpenCodeIntegration(voiceDir, true, plugins)
      writeFileSync(script, 'local changes')
      const skipped = await worker.request('voice.prepareUninstall', { confirm: true })
      assert.equal(skipped.ok, false)
      assert.match(skipped.message, /Skipped OpenCode cleanup.*Restart OpenCode/)
      assert.equal(readFileSync(script, 'utf8'), 'local changes')
      assert.ok(existsSync(config))
    } finally {
      await worker.deactivate()
    }
  } finally {
    if (previous === undefined) delete process.env.AGENT_VOICE_OPENCODE_CONFIG_DIR
    else process.env.AGENT_VOICE_OPENCODE_CONFIG_DIR = previous
    rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  }
})

test('only new completed local turns are captured, including long chats and released workers', async () => {
  const capture = new main.AgentCapture()
  const captured: main.Turn[] = []
  const deliver = async (_agent: main.OrcaAgent, turn: main.Turn) => { captured.push(turn) }
  const done = { orcaSessionId: 'session', hostId: 'local', kind: 'chat', agent: 'codex',
    state: 'done', worktreeId: 'work', updatedAt: Date.now(), lastAssistantMessage: 'old' }
  const working = { ...done, state: 'working' }
  const chat = { orcaSessionId: 'session', state: 'working',
    entries: [{ kind: 'message', role: 'user', text: 'Prompt' }] }
  let reads = 0
  const read = async () => { reads++; return chat }
  await capture.scan([done], read, deliver)
  await capture.scan([{ ...done, hostId: 'remote' }, done], read, deliver)
  assert.equal(reads, 0)
  await capture.scan([working], read, deliver)
  const finished = { ...done, lastAssistantMessage: 'New' }
  await capture.scan([finished], read, deliver)
  assert.deepEqual(captured, [])
  chat.state = 'done'
  chat.entries = [{ kind: 'message', role: 'assistant', text: 'New full reply' }]
  await capture.scan([finished], read, deliver)
  await capture.scan([finished], read, deliver)
  assert.deepEqual(captured, [{ prompt: 'Prompt', reply: 'New full reply', dispatched: false }])

  const row = { dispatchId: 'dispatch', taskId: 'task_42', runId: 'run', dispatchStatus: 'completed',
    projection: { host: { id: 'local' }, workspace: { id: 'work' } } }
  const tasks = async () => [{ id: row.taskId, spec: 'Worker prompt', completed_at: new Date().toISOString(),
    result: JSON.stringify({ provenance: 'worker_report', body: 'Worker result' }) }]
  await capture.workers([{ ...row, dispatchId: 'old' }], tasks, deliver)
  assert.equal(captured.length, 1)
  await capture.workers([row], tasks, deliver)
  await capture.workers([row], tasks, deliver)
  assert.deepEqual(captured[1], { prompt: 'Worker prompt', reply: 'Worker result', dispatched: true, bot: true })
  chat.entries.unshift({ kind: 'message', role: 'user', text: 'You are a dispatched worker. Your task ID is: task_42\n=== TASK ===\nWorker prompt' })
  chat.entries.splice(1, 0, { kind: 'message', role: 'user', text: '──── From: Orca agent mail' })
  await capture.scan([{ ...done, lastAssistantMessage: 'Worker reply' }], read, deliver)
  assert.equal(captured.length, 2)
})

test('agent mail and Look around runs are marked as bot turns', async () => {
  const mail = '──── From: ORCA_SESSION_ID:X (orca_session_id:x) (status) ────\nSubject: Done'
  const workerDone = '──── From: structworker_880558a7-3685-47f4-8d9b-6fb7875f8563 (worker_done) ────\nSubject: Done'
  assert.deepEqual(main.agentPrompt([
    { kind: 'message', role: 'user', text: 'Fix the player' },
    { kind: 'message', role: 'assistant', text: 'Started.' },
    { kind: 'message', role: 'user', text: mail }
  ]), { prompt: 'Fix the player', dispatched: false, task: undefined, fromAgent: true })
  assert.deepEqual(main.agentPrompt([
    { kind: 'message', role: 'user', text: 'Fix the player' },
    { kind: 'message', role: 'assistant', text: 'Started.' },
    { kind: 'message', role: 'user', text: workerDone }
  ]), { prompt: 'Fix the player', dispatched: false, task: undefined, fromAgent: false })
  assert.equal(main.agentPrompt([{ kind: 'message', role: 'user', text: mail }])?.fromAgent, true)
  assert.equal(main.agentPrompt([
    { kind: 'message', role: 'user', text: mail },
    { kind: 'message', role: 'user', text: 'Thanks, now ship it' }
  ])?.fromAgent, false)
  assert.equal(main.isMachineText(mail), true)
  assert.equal(main.isMachineText(workerDone), true)

  const captured: main.Turn[] = []
  const deliver = async (_agent: main.OrcaAgent, turn: main.Turn) => { captured.push(turn) }
  const started = Date.now()
  const base = { hostId: 'local', kind: 'chat', agent: 'claude', state: 'working', worktreeId: 'work', updatedAt: started + 1 }
  const chats: Record<string, { orcaSessionId: string; state: string; entries: { kind: string; role?: string; text?: string }[] }> = {
    look: { orcaSessionId: 'look', state: 'working', entries: [{ kind: 'message', role: 'user', text: 'Look for anything waiting' }] },
    person: { orcaSessionId: 'person', state: 'working', entries: [{ kind: 'message', role: 'user', text: 'Hello' }] }
  }
  const capture = new main.AgentCapture()
  const read = async (id: string) => chats[id]
  const agents = (state: string, preview: string) => [
    { ...base, orcaSessionId: 'look', title: main.LOOK_AROUND_TITLE, state, lastAssistantMessage: preview },
    { ...base, orcaSessionId: 'person', title: 'A chat', state, lastAssistantMessage: preview }
  ]
  await capture.scan(agents('working', ''), read, deliver)
  for (const chat of Object.values(chats)) {
    chat.state = 'done'
    chat.entries.push({ kind: 'message', role: 'assistant', text: 'Reply' })
  }
  await capture.scan(agents('done', 'Reply'), read, deliver)
  assert.deepEqual(captured, [
    { prompt: 'Look for anything waiting', reply: 'Reply', dispatched: false, bot: true },
    { prompt: 'Hello', reply: 'Reply', dispatched: false }
  ])
})

test('the Read links and IDs switch syncs as readLinksAndIds and defaults off', async () => {
  const dir = stateDir('agent-voice-links-', { ...main.DEFAULT_STATE, opencode_integration: false, focused_workspace_only: false })
  try {
    assert.equal(main.DEFAULT_STATE.read_links_and_ids, false)
    assert.equal(main.SETTING_KEYS.read_links_and_ids, 'readLinksAndIds')
    const host = mockHost({ settings: { opencodeIntegration: false, focusedWorkspaceOnly: false, voiceDir: dir } })
    const worker = await mountWorker(main, { host })
    assert.equal(host.data().settings.readLinksAndIds, false)
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('voice.speakText sends clean text over stdin with its label, and rejects empty text', async () => {
  const dir = stateDir('agent-voice-text-', { ...main.DEFAULT_STATE, record_history: false, opencode_integration: false, focused_workspace_only: false })
  try {
    const host = mockHost({ settings: { opencodeIntegration: false, focusedWorkspaceOnly: false, voiceDir: dir } })
    const worker = await mountWorker(main, { host })
    // Stand in for the Python side: record what it was asked to do, play nothing.
    writeFileSync(join(dir, 'speak_response.py'), [
      'import json, sys',
      'if sys.argv[1] == "--speak-text":',
      '    open(sys.argv[0] + ".calls", "w").write(json.dumps({"argv": sys.argv[1:], "stdin": sys.stdin.read()}))',
      'print("Reading.")'
    ].join('\n'), 'utf8')  // background --prepare and --voices calls must not overwrite the record
    assert.equal((await worker.request('voice.speakText', { text: '   ' })).ok, false)
    assert.equal((await worker.request('voice.speakText', { text: 'x'.repeat(main.SPEAK_TEXT_LIMIT + 1) })).ok, false)
    const verse = 'In the beginning God created the heaven and the earth.'
    const result = await worker.request('voice.speakText', { text: verse, label: '-Genesis 1:1' })
    assert.equal(result.ok, true)
    const call = JSON.parse(readFileSync(join(dir, 'speak_response.py.calls'), 'utf8'))
    assert.deepEqual(call.argv, ['--speak-text', '--label=-Genesis 1:1'])
    assert.equal(call.stdin, verse)
    assert.equal(existsSync(join(dir, '.voice-history.json')), false)
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('voice.transcript returns the Python rows and voice.speakEntry passes startSentence', async () => {
  const dir = stateDir('agent-voice-transcript-', { ...main.DEFAULT_STATE, opencode_integration: false, focused_workspace_only: false })
  try {
    const host = mockHost({ settings: { opencodeIntegration: false, focusedWorkspaceOnly: false, voiceDir: dir } })
    const worker = await mountWorker(main, { host })
    // Stand in for the Python side: log each call, answer --transcript for one known id.
    writeFileSync(join(dir, 'speak_response.py'), [
      'import json, sys',
      'open(sys.argv[0] + ".calls", "a").write(json.dumps(sys.argv[1:]) + "\\n")',
      'if sys.argv[1] == "--transcript":',
      '    known = sys.argv[2] == "abc"',
      '    print(json.dumps({"ok": known, "message": "", "lines": ["One.", "Two."] if known else []}))',
      'else:',
      '    print("Reading.")'
    ].join('\n'), 'utf8')
    assert.deepEqual(await worker.request('voice.transcript', { id: 'abc' }), { ok: true, message: '', lines: ['One.', 'Two.'] })
    assert.deepEqual((await worker.request('voice.transcript', { id: 'missing' })).lines, [])
    assert.equal((await worker.request('voice.transcript', { id: 'missing' })).ok, false)
    assert.equal((await worker.request('voice.transcript', { id: ' ' })).ok, false)
    await worker.request('voice.speakEntry', { id: 'abc', startSentence: 3 })
    await worker.request('voice.speakEntry', { id: 'abc', startSentence: 0 })
    await worker.request('voice.speakEntry', { id: 'abc' })
    const calls = readFileSync(join(dir, 'speak_response.py.calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(calls.filter(call => call[0] === '--speak-entry'),
      [['--speak-entry', 'abc', '--start', '3'], ['--speak-entry', 'abc'], ['--speak-entry', 'abc']])
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('heard position fields reach the voiceActivity storage key unchanged', async () => {
  const dir = stateDir('agent-voice-position-', { ...main.DEFAULT_STATE, opencode_integration: false, focused_workspace_only: false })
  try {
    const host = mockHost({ settings: { opencodeIntegration: false, focusedWorkspaceOnly: false, voiceDir: dir } })
    const worker = await mountWorker(main, { host })
    const timing = { positionMs: 1234, sentenceMs: 4000, tempo: 1.5, measuredAt: 1797670000000, elapsedMs: 9234, durationMs: 60000 }
    writeFileSync(join(dir, '.voice-status.json'), JSON.stringify({ phase: 'playing', pid: process.pid, sentence: 3, sentences: 9, ...timing }), 'utf8')
    const playback = () => (host.data().storage.voiceActivity as { playback?: Record<string, unknown> } | undefined)?.playback
    for (let i = 0; i < 60 && playback()?.positionMs !== 1234; i++) await sleep(50)
    const published = playback() ?? {}
    for (const [key, value] of Object.entries(timing)) assert.equal(published[key], value, key)
    assert.deepEqual((await worker.request('voice.status')).playback.positionMs, 1234)
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('transport commands act on the current read and quick reads toggle matching playback', async () => {
  const dir = stateDir('agent-voice-transport-', { ...main.DEFAULT_STATE, opencode_integration: false, focused_workspace_only: false })
  try {
    const host = mockHost({
      settings: { opencodeIntegration: false, focusedWorkspaceOnly: false, voiceDir: dir },
      results: {
        'workspace.readContext': { workspaceId: 'current', branch: 'main', displayName: 'current', terminals: [] },
        'workspace.list': {
          truncated: false,
          workspaces: [
            { id: 'current', kind: 'worktree', name: 'current', project: null, projectId: null, path: '/work/current', branch: 'main', hostId: 'local' },
            { id: 'other', kind: 'worktree', name: 'other', project: null, projectId: null, path: '/work/other', branch: 'main', hostId: 'local' }
          ]
        }
      }
    })
    const worker = await mountWorker(main, { host })
    writeFileSync(join(dir, '.voice-history.json'), JSON.stringify([
      { id: 'current-prompt', role: 'user', text: 'Current workspace prompt.', cwd: '/work/current/project' },
      { id: 'current-reply', role: 'assistant', text: 'Current workspace reply.', cwd: '/work/current/project' },
      { id: 'other-reply', role: 'assistant', text: 'Newer reply from another workspace.', cwd: '/work/other/project' }
    ]), 'utf8')
    // Stand in for the Python side: log each call and answer like it does.
    writeFileSync(join(dir, 'speak_response.py'), [
      'import json, sys',
      'open(sys.argv[0] + ".calls", "a").write(json.dumps(sys.argv[1:]) + "\\n")',
      'print({"--pause": "Paused.", "--resume": "Resumed.", "--seek": "Moved."}.get(sys.argv[1], "Reading the latest reply."))'
    ].join('\n'), 'utf8')
    const calls = () => existsSync(join(dir, 'speak_response.py.calls'))
      ? readFileSync(join(dir, 'speak_response.py.calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[])
        .filter(call => !['--prepare', '--voices'].includes(call[0]))  // background setup calls
      : []
    const status = (playback: Record<string, unknown>) =>
      writeFileSync(join(dir, '.voice-status.json'), JSON.stringify({ pid: process.pid, ...playback }), 'utf8')

    status({ phase: 'idle' })
    assert.equal(await worker.command('agent-voice.previous'), 'Nothing is playing.')
    assert.equal(await worker.command('agent-voice.next'), 'Nothing is playing.')
    assert.deepEqual(calls(), [])
    assert.equal(await worker.command('agent-voice.play-pause'), 'Reading the latest reply.')
    assert.deepEqual(calls(), [['--speak-history', 'assistant']])

    status({ phase: 'loading' })
    assert.equal(await worker.command('agent-voice.play-pause'), 'Preparing.')
    assert.equal(calls().length, 1)

    // Pause and resume write the flag directly (no Python start, so they act at once).
    const pauseFlag = join(dir, '.voice-pause')
    status({ phase: 'playing', sentence: 2, sentences: 5, paused: false })
    assert.equal(await worker.command('agent-voice.play-pause'), 'Paused.')
    assert.equal(readFileSync(pauseFlag, 'utf8'), String(process.pid))
    status({ phase: 'playing', sentence: 2, sentences: 5, paused: true })
    assert.equal(await worker.command('agent-voice.play-pause'), 'Resumed.')
    assert.equal(existsSync(pauseFlag), false)
    assert.equal(await worker.command('agent-voice.previous'), 'Moved.')
    assert.equal(await worker.command('agent-voice.next'), 'Moved.')
    await worker.request('voice.previous')
    await worker.request('voice.next')
    const seen = calls().slice(1)
    assert.deepEqual(seen, [['--seek', '-1'], ['--seek', '1'], ['--seek', '-1'], ['--seek', '1']])
    assert.equal((await worker.request('voice.speakLast', { role: 'assistant', workspaceOnly: true })).message, 'Reading the latest reply.')
    assert.deepEqual(calls().at(-1), ['--speak-entry', 'current-reply'])
    status({ phase: 'playing', source: 'manual', entry: 'current-reply', paused: false })
    assert.equal((await worker.request('voice.speakLast', { role: 'assistant', workspaceOnly: true, toggleCurrent: true })).message, 'Paused.')
    assert.equal(existsSync(pauseFlag), true)
    status({ phase: 'playing', source: 'manual', entry: 'current-reply', paused: true })
    assert.equal((await worker.request('voice.speakLast', { role: 'assistant', workspaceOnly: true, toggleCurrent: true })).message, 'Resumed.')
    assert.equal(existsSync(pauseFlag), false)
    status({ phase: 'playing', source: 'manual', entry: 'other-reply', paused: false })
    await worker.request('voice.speakLast', { role: 'assistant', workspaceOnly: true, toggleCurrent: true })
    assert.deepEqual(calls().at(-1), ['--speak-entry', 'current-reply'])
    status({ phase: 'playing', source: 'manual', entry: 'current-prompt', paused: false })
    assert.equal((await worker.request('voice.speakLast', { role: 'user', toggleCurrent: true })).message, 'Paused.')
    assert.equal(existsSync(pauseFlag), true)
    rmSync(pauseFlag)
    // Python decides whether the clipboard is the text being read (see test_speak_response.py).
    status({ phase: 'loading', source: 'selection', entry: null, paused: false })
    await worker.request('voice.speakSelection', { toggleCurrent: true })
    assert.deepEqual(calls().at(-1), ['--speak-selection', '--toggle'])
    writeFileSync(join(dir, '.voice-history.json'), JSON.stringify([
      { id: 'other-reply', role: 'assistant', text: 'Only another workspace has a reply.', cwd: '/work/other/project' }
    ]), 'utf8')
    assert.deepEqual(await worker.request('voice.speakLast', { role: 'assistant', workspaceOnly: true }), {
      ok: false,
      message: 'No reply from an agent in this workspace yet. Replies appear here once an agent answers.'
    })
    assert.deepEqual(calls().at(-1), ['--speak-selection', '--toggle'])
    assert.equal(worker.refusals.length, 0)
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('the reply queue reaches status and activity, with skip and clear-queue', async () => {
  const dir = stateDir('agent-voice-queue-', { ...main.DEFAULT_STATE, opencode_integration: false, focused_workspace_only: false })
  try {
    assert.equal(main.DEFAULT_STATE.announce_workspace, true)
    assert.equal(main.SETTING_KEYS.announce_workspace, 'announceWorkspace')
    const now = Date.now() / 1000
    writeFileSync(join(dir, '.voice-queue.json'), JSON.stringify({ entries: [
      { id: 'playing', pid: process.pid, playing: true, preview: 'Now', time: now },
      { id: 'q1', pid: process.pid, session: 's1', workspace: 'Scratch', agent: 'codex', preview: 'First waiting', time: now },
      { id: 'q2', pid: null, session: 's2', workspace: '', agent: '', preview: 'Second waiting', time: now },
      { id: 'dead', pid: 999999, preview: 'Gone', time: now },
      { id: 'stale', pid: null, preview: 'Never started', time: now - 600 }
    ] }), 'utf8')
    const expected = [
      { id: 'q1', workspace: 'Scratch', agent: 'codex', preview: 'First waiting' },
      { id: 'q2', preview: 'Second waiting' }
    ]
    assert.deepEqual(main.readVoiceStatus(dir).playback.queue, expected)
    assert.equal(main.readVoiceStatus(dir).playback.queued, 2)
    assert.deepEqual(main.readQueue(dir, false).map(q => q.preview), ['', ''])

    const host = mockHost({ settings: { opencodeIntegration: false, focusedWorkspaceOnly: false, voiceDir: dir } })
    const worker = await mountWorker(main, { host })
    assert.equal(host.data().settings.announceWorkspace, true)
    const playback = () => (host.data().storage.voiceActivity as { playback?: { queue?: unknown; queued?: number } } | undefined)?.playback
    for (let i = 0; i < 60 && playback()?.queued !== 2; i++) await sleep(50)
    assert.deepEqual(playback()?.queue, expected)

    writeFileSync(join(dir, 'speak_response.py'), [
      'import json, sys',
      'open(sys.argv[0] + ".calls", "a").write(json.dumps(sys.argv[1:]) + "\\n")',
      'print({"--skip": "Skipped.", "--clear-queue": "Cleared 2 waiting replies."}.get(sys.argv[1], ""))'
    ].join('\n'), 'utf8')
    assert.equal((await worker.request('voice.skip')).message, 'Skipped.')
    assert.equal((await worker.request('voice.clearQueue')).message, 'Cleared 2 waiting replies.')
    assert.equal(await worker.command('agent-voice.skip'), 'Skipped.')
    assert.equal(await worker.command('agent-voice.clear-queue'), 'Cleared 2 waiting replies.')
    const calls = readFileSync(join(dir, 'speak_response.py.calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[])
      .filter(call => !['--prepare', '--voices'].includes(call[0]))
    assert.deepEqual(calls, [['--skip'], ['--clear-queue'], ['--skip'], ['--clear-queue']])
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('panel heartbeats keep it visible, silence or a debounced hide report hides it', async () => {
  const saved = { ...main.PANEL_TIMING }
  Object.assign(main.PANEL_TIMING, { silenceMs: 120, hideDebounceMs: 60 })
  const changes: boolean[] = []
  const panel = new main.PanelVisibility((visible) => changes.push(visible))
  try {
    assert.equal(panel.visible, true)  // visible until the first report
    for (let i = 0; i < 5; i++) {
      panel.report(true)
      await sleep(60)
    }
    assert.equal(panel.visible, true)
    await sleep(200)  // no heartbeat: the page was closed
    assert.equal(panel.visible, false)
    panel.report(true)
    panel.report(false)
    await sleep(20)
    panel.report(true)  // a quick tab switch: shown again within the debounce
    await sleep(80)
    assert.equal(panel.visible, true)
    panel.report(false)
    await sleep(100)
    assert.equal(panel.visible, false)
    assert.deepEqual(changes, [false, true, false])
  } finally {
    panel.dispose()
    Object.assign(main.PANEL_TIMING, saved)
  }
})

test('a hidden panel pauses auto-read: queue kept, status bar and activity follow, enabled kept', async () => {
  const saved = { ...main.PANEL_TIMING }
  Object.assign(main.PANEL_TIMING, { silenceMs: 400, hideDebounceMs: 50 })
  const dir = stateDir('agent-voice-hidden-', { ...main.DEFAULT_STATE, voice: 'system:Fixture', opencode_integration: false, focused_workspace_only: false })
  try {
    assert.equal(main.DEFAULT_STATE.read_when_hidden, false)
    assert.equal(main.SETTING_KEYS.read_when_hidden, 'readWhenSidebarHidden')
    const host = mockHost({ settings: { opencodeIntegration: false, focusedWorkspaceOnly: false, voiceDir: dir } })
    const worker = await mountWorker(main, { host })
    assert.equal(host.data().settings.readWhenSidebarHidden, false)
    const enabledWrites = () => host.calls.filter((call) => call.method === 'settings.set' && (call.params as { key?: string })?.key === 'enabled').length
    const startupWrites = enabledWrites()  // the first sync mirrors every setting once
    const bar = () => (host.callsOf('statusBar.update') as { id: string; text: string; tooltip: string; tone: string }[]).filter((item) => item.id === 'agent-voice-toggle').at(-1)!
    const activity = () => host.data().storage.voiceActivity as { panelVisible?: boolean; autoReadActive?: boolean } | undefined
    const until = async (check: () => boolean) => { for (let i = 0; i < 80 && !check(); i++) await sleep(50) }
    const waiting = () => spawnSync('python3', ['-c', 'import playqueue; print(len(playqueue.waiting()))'], { cwd: dir, encoding: 'utf8' }).stdout.trim()

    assert.deepEqual(await worker.request('voice.panelVisible', { visible: true }), { ok: true })
    await until(() => activity()?.panelVisible === true)
    assert.equal(activity()?.autoReadActive, true)
    assert.equal(bar().text, '')

    spawnSync('python3', ['-c', 'import playqueue; playqueue.add("q1", session="s", preview="x")'], { cwd: dir })
    assert.equal(waiting(), '1')
    // The panel page closes without notice: no heartbeat for the silence timeout.
    await until(() => main.readVoiceState(dir).panel_hidden && activity()?.autoReadActive === false)
    assert.equal(main.readVoiceState(dir).panel_hidden, true)
    assert.equal(main.readVoiceState(dir).enabled, true)  // the saved preference is never written
    assert.equal(host.data().settings.enabled, true)
    assert.equal(activity()?.panelVisible, false)
    await until(() => bar().text === 'Off')
    assert.equal(waiting(), '1')  // kept for when the panel shows again
    assert.equal(bar().text, 'Off')
    assert.equal(bar().tone, 'neutral')
    assert.equal(bar().tooltip, 'Read agent replies aloud: OFF')

    // Keep reading when the sidebar is collapsed overrides the hidden panel.
    spawnSync('python3', [join(dir, 'speak_response.py'), '--write-state'], { input: JSON.stringify({ read_when_hidden: true }) })
    await until(() => host.data().settings.readWhenSidebarHidden === true && activity()?.autoReadActive === true)
    assert.equal(activity()?.autoReadActive, true)
    assert.equal(bar().text, '')

    // Shown again: visible, the queue is still there, enabled still untouched.
    await worker.request('voice.panelVisible', { visible: true })
    await until(() => !main.readVoiceState(dir).panel_hidden)
    assert.equal(main.readVoiceState(dir).panel_hidden, false)
    assert.equal(waiting(), '1')
    assert.equal(enabledWrites(), startupWrites)
    // A held reply is published as such and plays when asked for.
    spawnSync('python3', ['-c', 'import playqueue; playqueue.hold()'], { cwd: dir })
    assert.deepEqual(main.readQueue(dir, true), [{ id: 'q1', preview: 'x', held: true }])
    assert.equal((await worker.request('voice.playQueued', { id: 'q1' })).ok, true)
    assert.deepEqual(main.readQueue(dir, true), [{ id: 'q1', preview: 'x' }])
    assert.equal((await worker.request('voice.playQueued', { id: 'nope' })).ok, false)
    assert.equal((await worker.request('voice.playQueued', { id: '--stop' })).ok, false)
    assert.deepEqual(await worker.request('voice.panelVisible', { visible: 'yes' } as never), { ok: false })
    await worker.deactivate()
  } finally {
    Object.assign(main.PANEL_TIMING, saved)
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('one status bar item shows the state in effect, with a stop button only while reading', () => {
  const state = { ...main.DEFAULT_STATE }
  const idle = { playback: { phase: 'idle' as const }, setup: { phase: 'idle' as const } }
  const view = (s: typeof state, visible: boolean, status: Parameters<typeof main.statusBarView>[2]) => main.statusBarView(s, visible, status)

  const on = view(state, true, idle)
  assert.deepEqual([on.main.text, on.main.icon, on.main.tone], ['', 'bot', 'neutral'])
  assert.equal(on.stop.visible, false)
  assert.equal(on.main.tooltip, 'Read agent replies aloud: ON')
  assert.equal(view({ ...state, enabled: false }, true, idle).main.tooltip, 'Read agent replies aloud: OFF')
  assert.deepEqual([view({ ...state, enabled: false }, true, idle).main.text, view({ ...state, enabled: false }, true, idle).main.tone], ['Off', 'neutral'])
  // Panel hidden: muted unless Keep reading when the sidebar is collapsed.
  assert.equal(view(state, false, idle).main.text, 'Off')
  assert.equal(view(state, false, idle).main.tooltip, 'Read agent replies aloud: OFF')
  assert.equal(view({ ...state, read_when_hidden: true }, false, idle).main.text, '')

  const playing = { phase: 'playing' as const, workspace: 'agent-voice-opencode-long-name', preview: 'Done.', queued: 2 }
  const reading = view(state, true, { playback: playing, setup: { phase: 'idle' } })
  assert.equal(reading.main.text, 'agent-voice-ope\u2026 +2')
  assert.deepEqual([reading.main.icon, reading.main.tone, reading.stop.visible], ['pause', 'accent', true])
  assert.equal(reading.main.tooltip, 'Reading. Click to pause')
  assert.equal(reading.stop.tooltip, 'Stop reading')
  const loading = view(state, true, { playback: { ...playing, phase: 'loading' }, setup: { phase: 'idle' } })
  assert.equal(loading.main.tooltip, 'Preparing to read')
  const paused = view(state, true, { playback: { ...playing, paused: true, queued: 0 }, setup: { phase: 'idle' } })
  assert.deepEqual([paused.main.text, paused.main.icon], ['Paused', 'play'])
  assert.equal(paused.main.tooltip, 'Paused. Click to resume')

  const setup = view(state, true, { playback: { phase: 'idle' }, setup: { phase: 'downloading', progress: 0.5 } })
  assert.deepEqual([setup.main.text, setup.main.tone], ['Setting up voice 50%', 'warning'])
  assert.equal(setup.main.tooltip, 'Setting up the voice')
  const failed = view(state, true, { playback: { phase: 'idle' }, setup: { phase: 'error', message: 'Could not download the Piper voice model' } })
  assert.equal(failed.main.tone, 'warning')
  assert.ok(failed.main.text.length <= 24)
  assert.equal(failed.main.tooltip, 'Voice setup failed')
  for (const v of [on, reading, paused, setup, failed]) assert.ok(!/AgentVoice/.test(v.main.text))
})

test('the status bar click pauses, resumes or toggles auto-read by state', async () => {
  const dir = stateDir('agent-voice-bar-', { ...main.DEFAULT_STATE, voice: 'system:Fixture', opencode_integration: false, focused_workspace_only: false })
  try {
    const host = mockHost({ settings: { opencodeIntegration: false, focusedWorkspaceOnly: false, voiceDir: dir } })
    const worker = await mountWorker(main, { host })
    const items = host.callsOf('statusBar.update') as { id: string; visible?: boolean }[]
    assert.ok(items.some((item) => item.id === 'agent-voice-stop' && item.visible === false))
    assert.equal(await worker.command('agent-voice.status-action'), 'AgentVoice OFF')
    assert.equal(host.data().settings.enabled, false)
    assert.match(String(await worker.command('agent-voice.status-action')), /^AgentVoice ON/)
    writeFileSync(join(dir, '.voice-status.json'), JSON.stringify({ phase: 'playing', pid: process.pid, workspace: 'scratch' }), 'utf8')
    writeFileSync(join(dir, 'speak_response.py'), 'import sys\nprint({"--pause": "Paused.", "--resume": "Resumed."}.get(sys.argv[1], ""))\n', 'utf8')
    assert.equal(await worker.command('agent-voice.status-action'), 'Paused.')
    assert.equal(worker.refusals.length, 0)
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('the Read tables aloud switch syncs as readTables and defaults off', async () => {
  const dir = stateDir('agent-voice-tables-', { ...main.DEFAULT_STATE, voice: 'system:Fixture', opencode_integration: false, focused_workspace_only: false })
  try {
    assert.equal(main.DEFAULT_STATE.read_tables, false)
    assert.equal(main.SETTING_KEYS.read_tables, 'readTables')
    const host = mockHost({ settings: { opencodeIntegration: false, focusedWorkspaceOnly: false, voiceDir: dir } })
    const worker = await mountWorker(main, { host })
    assert.equal(host.data().settings.readTables, false)
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('the Read technical output switch syncs as readTechnicalOutput and defaults off', async () => {
  const dir = stateDir('agent-voice-technical-', { ...main.DEFAULT_STATE, voice: 'system:Fixture', opencode_integration: false, focused_workspace_only: false })
  try {
    assert.equal(main.DEFAULT_STATE.read_technical_output, false)
    assert.equal(main.SETTING_KEYS.read_technical_output, 'readTechnicalOutput')
    const host = mockHost({ settings: { opencodeIntegration: false, focusedWorkspaceOnly: false, voiceDir: dir } })
    const worker = await mountWorker(main, { host })
    assert.equal(host.data().settings.readTechnicalOutput, false)
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('an old Skip technical output that was off becomes Read technical output on', async () => {
  const { read_technical_output: _new, ...old } = main.DEFAULT_STATE
  const dir = stateDir('agent-voice-technical-old-', { ...old, skip_technical_output: false, voice: 'system:Fixture', opencode_integration: false, focused_workspace_only: false } as never)
  try {
    const host = mockHost({ settings: { opencodeIntegration: false, focusedWorkspaceOnly: false, voiceDir: dir } })
    const worker = await mountWorker(main, { host })
    assert.equal(host.data().settings.readTechnicalOutput, true)
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('quiet mode: status bar, commands, a restart and its end with the panel closed', async () => {
  const dir = stateDir('agent-voice-quiet-', { ...main.DEFAULT_STATE, voice: 'system:Fixture', opencode_integration: false, focused_workspace_only: false, read_when_hidden: true })
  try {
    const host = mockHost({ settings: { opencodeIntegration: false, focusedWorkspaceOnly: false, voiceDir: dir } })
    let worker = await mountWorker(main, { host })
    const bar = () => (host.callsOf('statusBar.update') as { id: string; text: string; tooltip: string }[]).filter((item) => item.id === 'agent-voice-toggle').at(-1)!
    const activity = () => host.data().storage.voiceActivity as { quietUntil?: number; autoReadActive?: boolean } | undefined
    const until = async (check: () => boolean) => { for (let i = 0; i < 100 && !check(); i++) await sleep(50) }

    assert.match(String(await worker.command('agent-voice.quiet-30')), /^Quiet until \d\d:\d\d\.$/)
    await until(() => bar().text === 'Quiet')
    assert.equal(bar().text, 'Quiet')
    assert.match(bar().tooltip, /^Quiet until \d\d:\d\d$/)
    await until(() => activity()?.autoReadActive === false)
    assert.equal(activity()?.autoReadActive, false)
    assert.equal(host.data().settings.enabled, true)

    await worker.deactivate()
    worker = await mountWorker(main, { host })
    await until(() => (activity()?.quietUntil ?? 0) > Date.now())
    assert.ok(main.readVoiceState(dir).quiet_until > Date.now())
    assert.equal(bar().text, 'Quiet')

    // It runs out: no panel and no request, the worker's own timer notices.
    spawnSync('python3', [join(dir, 'speak_response.py'), '--write-state'], { input: JSON.stringify({ quiet_until: Date.now() + 300 }) })
    await until(() => bar().text === '' && activity()?.autoReadActive === true)
    assert.equal(bar().tooltip, 'Read agent replies aloud: ON')
    assert.equal(activity()?.quietUntil, 0)

    assert.equal((await worker.request('voice.quiet', { mode: 'on' })).message, 'Quiet until you turn it off.')
    // A click on the status bar ends quiet mode and leaves Auto-read alone.
    assert.equal(await worker.command('agent-voice.status-action'), 'Quiet mode is off.')
    assert.equal(main.readVoiceState(dir).quiet_until, 0)
    assert.equal(main.readVoiceState(dir).enabled, true)
    await worker.request('voice.quiet', { mode: '60' })
    assert.equal(await worker.command('agent-voice.quiet-off'), 'Quiet mode is off.')
    assert.equal((await worker.request('voice.quiet', { mode: '--stop' } as never)).ok, false)
    assert.equal(worker.refusals.length, 0)
  } finally {
    for (const worker of [...mounted]) await worker.deactivate().catch(() => {})
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('a reading shows over quiet mode in the status bar', () => {
  const now = Date.now()
  const status = { playback: { phase: 'playing' as const, workspace: 'web' }, setup: { phase: 'idle' as const } }
  assert.equal(main.statusBarView(main.DEFAULT_STATE, true, status, now + 1000, now).main.text, 'web')
  assert.equal(main.statusBarView(main.DEFAULT_STATE, true, { ...status, playback: { phase: 'idle' } }, now + 1000, now).main.text, 'Quiet')
  assert.equal(main.statusBarView(main.DEFAULT_STATE, true, { ...status, playback: { phase: 'idle' } }, now, now).main.text, '')
})

test('voice library disables voices globally and moves the main voice to an enabled fallback', async () => {
  const dir = stateDir('agent-voice-library-', { ...main.DEFAULT_STATE, opencode_integration: false })
  try {
    const host = mockHost({ settings: { opencodeIntegration: false, voiceDir: dir } })
    const worker = await mountWorker(main, { host })
    const disabled = main.DEFAULT_STATE.voice
    const result = await worker.request('voice.setVoiceEnabled', { id: disabled, enabled: false })
    assert.equal(result.ok, true)
    assert.match(result.message, /is off\. The main voice is now Amelia/)
    assert.ok(main.readVoiceState(dir).disabled_voices.includes(disabled))
    assert.equal(host.data().settings.voice, 'neutts:amelia')
    const assignment = await worker.request('voice.setWorkspaceVoice', { path: '/w/example', voice: disabled })
    assert.equal(assignment.ok, false)
    assert.match(assignment.message, /turned off\. Turn it on in Settings > Voice library/)

    const enabled = await worker.request('voice.setVoiceEnabled', { id: disabled, enabled: true })
    assert.equal(enabled.ok, true)
    assert.match(enabled.message, /is on again/)
    assert.ok(!main.readVoiceState(dir).disabled_voices.includes(disabled))

    // Choosing a turned-off voice as the main voice (here from the CLI side) turns it back on.
    assert.equal((await worker.request('voice.setVoiceEnabled', { id: 'piper:en_GB-alan-medium', enabled: false })).ok, true)
    spawnSync('python3', [join(dir, 'speak_response.py'), '--write-state'], { input: JSON.stringify({ voice: 'piper:en_GB-alan-medium' }) })
    for (let i = 0; i < 100 && main.readVoiceState(dir).disabled_voices.includes('piper:en_GB-alan-medium'); i++) await sleep(50)
    assert.ok(!main.readVoiceState(dir).disabled_voices.includes('piper:en_GB-alan-medium'))
    assert.equal(worker.refusals.length, 0)
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('workspace voices: off by default, given out when on, saved per workspace', async () => {
  const dir = stateDir('agent-voice-workspaces-', { ...main.DEFAULT_STATE, voice: 'en-US-AndrewMultilingualNeural', opencode_integration: false, focused_workspace_only: false })
  try {
    assert.equal(main.DEFAULT_STATE.workspace_voices, false)
    const space = (name: string, hostId = 'local') => ({ id: `id-${name}`, kind: 'worktree', name, project: null, projectId: null, path: `/w/${name}`, branch: 'main', hostId })
    writeFileSync(join(dir, '.voice-history.json'), JSON.stringify([
      { id: '1', role: 'assistant', text: 'Done.', cwd: '/w/web/src' }, { id: '2', role: 'assistant', text: 'Done.', cwd: '/w/api' }
    ]), 'utf8')
    const host = mockHost({
      settings: { opencodeIntegration: false, focusedWorkspaceOnly: false, voiceDir: dir },
      results: {
        'workspace.readContext': { workspaceId: 'id-api', branch: 'main', displayName: 'api', terminals: [] },
        'workspace.list': { workspaces: [space('web'), space('api'), space('docs'), space('far', 'ssh:box')], truncated: false }
      }
    })

    const worker = await mountWorker(main, { host })
    const rows = () => (host.data().storage.voiceActivity as { workspaceVoices?: { name: string; voice: string; auto: boolean; path: string }[] } | undefined)?.workspaceVoices
    const until = async (check: () => boolean) => { for (let i = 0; i < 100 && !check(); i++) await sleep(50) }
    assert.equal(host.data().settings.workspaceVoices, false)
    assert.equal(existsSync(join(dir, '.voice-workspaces.json')), false)
    assert.equal(rows(), undefined)

    spawnSync('python3', [join(dir, 'speak_response.py'), '--write-state'], { input: JSON.stringify({ workspace_voices: true }) })
    await until(() => rows()?.length === 2)
    assert.deepEqual(rows(), [
      { path: '/w/api', name: 'api', voice: '', auto: true }, // in focus, so it keeps the main voice
      { path: '/w/web', name: 'web', voice: 'en-US-AvaMultilingualNeural', auto: true }
    ])
    assert.equal((await worker.request('voice.setWorkspaceVoice', { path: '/w/web', voice: 'en-US-JennyNeural' })).ok, true)
    await until(() => rows()?.[1].voice === 'en-US-JennyNeural')
    assert.deepEqual(rows()?.[1], { path: '/w/web', name: 'web', voice: 'en-US-JennyNeural', auto: false })
    assert.equal((await worker.request('voice.setWorkspaceVoice', { path: '/w/docs', voice: 'main' })).ok, false)
    assert.equal((await worker.request('voice.setWorkspaceVoice', { path: '/w/web', voice: ' ' })).ok, false)
    assert.equal(worker.refusals.length, 0)
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
