import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import './protocol'

type VoiceState = {
  enabled: boolean
  voice: string
  rate: string
  volume: number
  mute_background: boolean
  opencode_integration: boolean
  focused_workspace_only: boolean
  last_hash: string
}

// Bundled voice scripts ship in <plugin root>/voice. Orca imports this worker from the
// installed plugin folder, so the path resolves for any user and install location.
const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const BUNDLED_VOICE_DIR = join(PLUGIN_ROOT, 'voice')
const BUNDLED_OPENCODE_PLUGIN = join(PLUGIN_ROOT, 'opencode', 'agent-voice.js')
const ALLOWED_RATES = new Set(['-25%', '-15%', '-5%', '+5%', '+15%', '+25%', '+32%', '+50%', '+64%', '+75%', '+100%', '+153%'])
const DEFAULT_STATE: VoiceState = {
  enabled: true,
  voice: 'en-US-AndrewMultilingualNeural',
  rate: '-5%',
  volume: 100,
  mute_background: true,
  opencode_integration: true,
  focused_workspace_only: true,
  last_hash: ''
}

function allowedRate(value: unknown, fallback: string): string {
  return typeof value === 'string' && ALLOWED_RATES.has(value) ? value : fallback
}

function clampVolume(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(100, Math.round(n)))
}

function statePath(voiceDir: string): string {
  return join(voiceDir, '.voice-state')
}

function pidPath(voiceDir: string): string {
  return join(voiceDir, '.voice-play.pid')
}

export function readVoiceState(voiceDir: string): VoiceState {
  try {
    const raw = JSON.parse(readFileSync(statePath(voiceDir), 'utf8')) as Partial<VoiceState>
    return {
      ...DEFAULT_STATE,
      ...raw,
      rate: allowedRate(raw.rate, DEFAULT_STATE.rate),
      volume: clampVolume(raw.volume, DEFAULT_STATE.volume)
    }
  } catch {
    return { ...DEFAULT_STATE }
  }
}

function writeVoiceStateLocal(voiceDir: string, state: VoiceState): void {
  const target = statePath(voiceDir)
  const tmp = `${target}.tmp`
  const payload = JSON.stringify(state, null, 2)
  try {
    writeFileSync(tmp, payload, 'utf8')
    renameSync(tmp, target)
  } catch {
    writeFileSync(target, payload, 'utf8')
  }
}

export function writeVoiceState(voiceDir: string, state: VoiceState): void {
  const script = join(voiceDir, 'speak_response.py')
  if (!existsSync(script)) {
    // Script-less temporary folders are used by hermetic worker tests.
    writeVoiceStateLocal(voiceDir, state)
    return
  }
  const result = spawnSync(pythonFor(voiceDir), [script, '--write-state'], {
    input: JSON.stringify(state),
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
    timeout: 5000
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`Voice state writer exited with code ${result.status ?? 'unknown'}`)
  }
}

export function toggleVoiceState(
  voiceDir: string,
  key: 'enabled' | 'opencode_integration' | 'mute_background'
): VoiceState {
  const script = join(voiceDir, 'speak_response.py')
  if (!existsSync(script)) {
    const current = readVoiceState(voiceDir)
    const next: VoiceState = { ...current, [key]: !current[key] }
    writeVoiceStateLocal(voiceDir, next)
    return next
  }
  const result = spawnSync(pythonFor(voiceDir), [script, '--toggle-state'], {
    input: JSON.stringify({ key }),
    stdio: ['pipe', 'pipe', 'ignore'],
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5000
  })
  if (result.error) throw result.error
  if (result.status !== 0 || typeof result.stdout !== 'string') {
    throw new Error(`Voice state toggle exited with code ${result.status ?? 'unknown'}`)
  }
  const updated = JSON.parse(result.stdout) as Partial<VoiceState>
  return { ...readVoiceState(voiceDir), ...updated }
}

export function stopPlayback(voiceDir: string): boolean {
  const script = join(voiceDir, 'speak_response.py')
  if (existsSync(script)) {
    const hadPlayback = existsSync(pidPath(voiceDir))
    const result = spawnSync(pythonFor(voiceDir), [script, '--stop'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5000
    })
    if (!result.error && result.status === 0) return hadPlayback
  }
  const pf = pidPath(voiceDir)
  if (!existsSync(pf)) return false
  let killed = false
  try {
    const pid = Number.parseInt(readFileSync(pf, 'utf8').trim(), 10)
    if (Number.isInteger(pid) && pid > 0) {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/F', '/PID', String(pid)], {
          stdio: 'ignore',
          windowsHide: true
        })
      } else {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // already exited
        }
      }
      killed = true
    }
  } catch {
    // ignore malformed pid
  }
  try {
    unlinkSync(pf)
  } catch {
    // ignore
  }
  return killed
}

function shortVoiceLabel(voice: string): string {
  const last = voice.split('-').pop() ?? voice
  return last.replace(/Neural$/i, '')
}

async function getVoiceDir(orca: OrcaWorkerApi): Promise<string> {
  const configured = await orca.settings.get('voiceDir')
  return typeof configured === 'string' && configured.trim() ? configured.trim() : BUNDLED_VOICE_DIR
}

function venvPython(voiceDir: string): string {
  return process.platform === 'win32'
    ? join(voiceDir, '.venv', 'Scripts', 'python.exe')
    : join(voiceDir, '.venv', 'bin', 'python')
}

function pythonFor(voiceDir: string): string {
  const venv = venvPython(voiceDir)
  if (existsSync(venv)) return venv
  return process.platform === 'win32' ? 'python' : 'python3'
}

export function syncVoiceScripts(voiceDir: string, bundledDir = BUNDLED_VOICE_DIR): void {
  if (resolve(voiceDir) === resolve(bundledDir)) return
  for (const name of ['speak_response.py', 'voice.py', 'voice_sample.py']) {
    const source = join(bundledDir, name)
    if (existsSync(source)) writeFileIfChanged(join(voiceDir, name), readFileSync(source, 'utf8'))
  }
}

export function openCodePluginsDir(env: Record<string, string | undefined> = process.env): string {
  const configured = env.AGENT_VOICE_OPENCODE_CONFIG_DIR?.trim() || env.OPENCODE_CONFIG_DIR?.trim()
  if (configured) return join(configured, 'plugins')
  const configHome = env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config')
  return join(configHome, 'opencode', 'plugins')
}

function writeFileIfChanged(path: string, contents: string): void {
  try {
    if (readFileSync(path, 'utf8') === contents) return
  } catch {
    // Missing or unreadable files are replaced below.
  }
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, contents, 'utf8')
    renameSync(tmp, path)
  } catch {
    writeFileSync(path, contents, 'utf8')
    try {
      unlinkSync(tmp)
    } catch {
      // The temporary file may not have been created.
    }
  }
}

export function focusedWorkspacePath(voiceDir: string): string {
  return join(voiceDir, '.voice-focused-workspace')
}

export function historyPath(voiceDir: string): string {
  return join(voiceDir, '.voice-history.json')
}

export type HistoryEntry = {
  id: string
  role: 'user' | 'assistant'
  text: string
  source?: string
  sessionID?: string
  timestamp?: number
}

export function readHistory(voiceDir: string): HistoryEntry[] {
  try {
    const raw = JSON.parse(readFileSync(historyPath(voiceDir), 'utf8')) as unknown
    const list =
      raw && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray((raw as { entries?: unknown }).entries)
        ? (raw as { entries: unknown[] }).entries
        : Array.isArray(raw)
          ? raw
          : []
    return list.filter(
      (entry): entry is HistoryEntry =>
        Boolean(entry) &&
        typeof entry === 'object' &&
        typeof (entry as HistoryEntry).id === 'string' &&
        ((entry as HistoryEntry).role === 'user' || (entry as HistoryEntry).role === 'assistant') &&
        typeof (entry as HistoryEntry).text === 'string' &&
        (entry as HistoryEntry).text.trim().length > 0
    )
  } catch {
    return []
  }
}

function runSpeakScript(
  voiceDir: string,
  scriptArgs: string[],
  timeoutMs = 8000
): { ok: boolean; message: string } {
  const script = join(voiceDir, 'speak_response.py')
  if (!existsSync(script)) return { ok: false, message: `speak_response.py not found at ${script}` }
  const result = spawnSync(pythonFor(voiceDir), [script, ...scriptArgs], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    timeout: timeoutMs
  })
  if (result.error) return { ok: false, message: String(result.error) }
  const message = (result.stdout || '').trim()
  if (result.status === 0) return { ok: true, message: message || 'Reading aloud.' }
  return { ok: false, message: message || 'Could not start readback.' }
}

async function speakFromVoiceDir(
  orca: OrcaWorkerApi,
  scriptArgs: string[],
  fallback: string
): Promise<{ ok: boolean; message: string }> {
  const dir = await getVoiceDir(orca)
  const result = runSpeakScript(dir, scriptArgs)
  return result.message ? result : { ok: result.ok, message: fallback }
}

export async function refreshFocusedWorkspace(orca: OrcaWorkerApi, voiceDir: string): Promise<void> {
  const context = await orca.host.call('workspace.readContext', {})
  const workspaceId = context?.workspaceId
  if (!workspaceId) {
    writeFileIfChanged(focusedWorkspacePath(voiceDir), 'null\n')
    return
  }
  const result = await orca.host.call('workspace.list', { includeStatus: false })
  const workspace = result.workspaces.find((row) => row.id === workspaceId)
  const payload = {
    workspaceId,
    path: workspace?.path || '',
    hostId: workspace?.hostId || null,
    displayName: context?.displayName || workspace?.name || ''
  }
  writeFileIfChanged(focusedWorkspacePath(voiceDir), `${JSON.stringify(payload, null, 2)}\n`)
}

export async function syncOpenCodeIntegration(
  voiceDir: string,
  enabled = true,
  pluginsDir = openCodePluginsDir()
): Promise<{ installed: boolean; enabled: boolean; pluginPath: string; configPath: string }> {
  const pluginPath = join(pluginsDir, 'agent-voice.js')
  const configPath = join(pluginsDir, 'agent-voice.config.json')
  // Disabling is stored in .voice-state; never touch global files on this path.
  if (!enabled) {
    return { installed: existsSync(pluginPath), enabled: false, pluginPath, configPath }
  }
  writeFileIfChanged(pluginPath, readFileSync(BUNDLED_OPENCODE_PLUGIN, 'utf8'))
  writeFileIfChanged(configPath, `${JSON.stringify({ enabled, voiceDir }, null, 2)}\n`)
  return { installed: existsSync(pluginPath), enabled, pluginPath, configPath }
}

async function refreshStatusBar(orca: OrcaWorkerApi, state: VoiceState): Promise<void> {
  const label = shortVoiceLabel(state.voice)
  await orca.host.call('statusBar.update', {
    id: 'agent-voice-toggle',
    text: state.enabled ? `Voice: ${label}` : 'Voice: OFF',
    icon: state.enabled ? 'play' : 'pause',
    tone: state.enabled ? 'success' : 'neutral',
    tooltip: state.enabled
      ? `AgentVoice ON (${state.voice} @ ${state.rate}) — click or Ctrl+Alt+V to mute`
      : 'AgentVoice OFF — click or Ctrl+Alt+V to enable'
  })
}

async function syncFromSettings(orca: OrcaWorkerApi): Promise<VoiceState> {
  const voiceDir = await getVoiceDir(orca)
  try {
    syncVoiceScripts(voiceDir)
  } catch (err) {
    orca.log(`Voice scripts sync error: ${String(err)}`)
  }
  const disk = readVoiceState(voiceDir)
  const all = await orca.settings.get()
  const savedRate = typeof all.rate === 'string' && ALLOWED_RATES.has(all.rate) ? all.rate : ''
  const next: VoiceState = {
    enabled: typeof all.enabled === 'boolean' ? all.enabled : disk.enabled,
    voice: typeof all.voice === 'string' && all.voice ? all.voice : disk.voice,
    rate: savedRate || allowedRate(disk.rate, DEFAULT_STATE.rate),
    volume: clampVolume(all.volume, disk.volume),
    mute_background:
      typeof all.muteBackground === 'boolean' ? all.muteBackground : disk.mute_background,
    opencode_integration:
      typeof all.opencodeIntegration === 'boolean' ? all.opencodeIntegration : disk.opencode_integration,
    focused_workspace_only:
      typeof all.focusedWorkspaceOnly === 'boolean' ? all.focusedWorkspaceOnly : disk.focused_workspace_only,
    last_hash: disk.last_hash
  }
  writeVoiceState(voiceDir, next)
  if (typeof all.rate === 'string' && all.rate && !ALLOWED_RATES.has(all.rate)) {
    try {
      await orca.settings.set('rate', next.rate)
    } catch (err) {
      orca.log(`Rate migration error: ${String(err)}`)
    }
  }
  if (!next.enabled) stopPlayback(voiceDir)
  await refreshStatusBar(orca, next)
  if (next.opencode_integration) {
    try {
      await syncOpenCodeIntegration(voiceDir, true)
    } catch (err) {
      orca.log(`OpenCode integration sync error: ${String(err)}`)
    }
  }
  if (next.focused_workspace_only) {
    try {
      await refreshFocusedWorkspace(orca, voiceDir)
    } catch (err) {
      orca.log(`Focused workspace sync error: ${String(err)}`)
    }
  }
  return next
}

function startTestVoice(voiceDir: string): { ok: boolean; message: string } {
  const script = join(voiceDir, 'voice.py')
  if (!existsSync(script)) {
    return { ok: false, message: `voice.py not found at ${script}` }
  }
  const state = readVoiceState(voiceDir)
  const python = pythonFor(voiceDir)
  try {
    const child = spawn(python, [script, 'test'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    })
    child.on('error', () => {})
    child.unref()
  } catch (err) {
    return { ok: false, message: `Could not start test voice: ${String(err)}` }
  }
  return {
    ok: true,
    message: `Playing test line with ${shortVoiceLabel(state.voice)} at ${state.rate}.`
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  let syncing = false

  // Sync Orca's saved settings into the shared .voice-state file on startup.
  await syncFromSettings(orca).catch((err) => orca.log(`settings sync error: ${String(err)}`))

  orca.settings.onDidChange(() => {
    if (syncing) return
    void syncFromSettings(orca).catch((err) => orca.log(`settings sync error: ${String(err)}`))
  })

  orca.events.on('workspace.changed', () => {
    void (async () => {
      const enabled = await orca.settings.get('focusedWorkspaceOnly')
      if (enabled !== true) return
      const dir = await getVoiceDir(orca)
      await refreshFocusedWorkspace(orca, dir)
    })().catch((err) => orca.log(`Focused workspace sync error: ${String(err)}`))
  })

  orca.panels.handle('voice.test', async () => {
    const dir = await getVoiceDir(orca)
    return startTestVoice(dir)
  })

  orca.panels.handle('voice.stop', async () => {
    const dir = await getVoiceDir(orca)
    const stopped = stopPlayback(dir)
    return {
      stopped,
      message: stopped ? 'Stopped voice playback.' : 'No active voice playback.'
    }
  })

  orca.panels.handle('voice.history', async () => {
    const dir = await getVoiceDir(orca)
    return { entries: readHistory(dir).slice(-12).reverse() }
  })

  orca.panels.handle('voice.speakEntry', async (input) => {
    const id = input && typeof input.id === 'string' ? input.id.trim() : ''
    if (!id) return { ok: false, message: 'No message selected.' }
    return speakFromVoiceDir(orca, ['--speak-entry', id], 'Could not read that message.')
  })

  orca.panels.handle('voice.speakSelection', async () => {
    return speakFromVoiceDir(orca, ['--speak-selection'], 'No selected text found on the clipboard.')
  })

  orca.panels.handle('voice.speakLast', async (input) => {
    const role = input && input.role === 'user' ? 'user' : 'assistant'
    return speakFromVoiceDir(
      orca,
      ['--speak-history', role],
      role === 'user' ? 'No recent prompt to read.' : 'No recent reply to read.'
    )
  })

  orca.commands.register('agent-voice.toggle', async () => {
    const dir = await getVoiceDir(orca)
    const next = toggleVoiceState(dir, 'enabled')
    if (!next.enabled) stopPlayback(dir)
    syncing = true
    try {
      await orca.settings.set('enabled', next.enabled)
    } finally {
      syncing = false
    }
    await refreshStatusBar(orca, next)
    return next.enabled
      ? `AgentVoice ON (${next.voice} @ ${next.rate})`
      : 'AgentVoice OFF'
  })

  orca.commands.register('agent-voice.stop', async () => {
    const dir = await getVoiceDir(orca)
    const stopped = stopPlayback(dir)
    return stopped ? 'Stopped voice playback.' : 'No active voice playback.'
  })

  orca.commands.register('agent-voice.test', async () => {
    const dir = await getVoiceDir(orca)
    return startTestVoice(dir).message
  })

  orca.commands.register('agent-voice.speak-selection', async () => {
    return (await speakFromVoiceDir(orca, ['--speak-selection'], 'No selected text found on the clipboard.')).message
  })

  orca.commands.register('agent-voice.read-last-reply', async () => {
    return (await speakFromVoiceDir(orca, ['--speak-history', 'assistant'], 'No recent reply to read.')).message
  })

  orca.commands.register('agent-voice.read-last-user', async () => {
    return (await speakFromVoiceDir(orca, ['--speak-history', 'user'], 'No recent prompt to read.')).message
  })
}
