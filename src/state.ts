// File and Python I/O shared by the worker. `.voice-state` in the voice folder is the single
// source of truth; every write goes through speak_response.py so it shares the hook's lock.
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, statSync, openSync, readdirSync, readSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { HistoryEntry, PlaybackStatus, QueuedReply, SetupStatus, SpeakResult, VoiceStatus, WorkspaceVoice } from './protocol'
import { isPiperCatalogVoice, type PiperCatalogVoice } from './piper-catalog'
import { DEFAULT_VOICE, PIPER_PREFIX, isLocal } from './voices'
import { parseWorkspaceVoices } from './workspace-voices'

export type VoiceState = {
  record_history: boolean
  enabled: boolean
  voice: string
  rate: string
  volume: number
  mute_background: boolean
  opencode_integration: boolean
  focused_workspace_only: boolean
  /** Read links' addresses, commit hashes and IDs instead of leaving them out. */
  read_links_and_ids: boolean
  /** Say "From <workspace>." (after a short chime) before a reply from another workspace. */
  announce_workspace: boolean
  /** Keep reading new replies aloud while the AgentVoice panel is not showing. */
  read_when_hidden: boolean
  /** Read table rows aloud instead of a short "A table with N rows." */
  read_tables: boolean
  /** Read command output, diffs, file lists and config instead of a short mention. */
  read_technical_output: boolean
  /** Give each workspace its own voice (kept in `.voice-workspaces.json`). */
  workspace_voices: boolean
  /** Keep NeuTTS Mini 1 loaded in a local helper between replies (auto-exits after 10 min idle). */
  keep_neutts_warm: boolean
  /** Voice-library preferences; private to the plugin, not mirrored to Orca settings. */
  disabled_voices: string[]
  piper_voices: PiperCatalogVoice[]
  last_hash: string
  /** Quiet mode for calls: epoch milliseconds when it ends, -1 until turned off, 0 when off. Written by Python. */
  quiet_until: number
  /**
   * Written by the worker, never by settings: the panel is not showing, so automatic reading
   * pauses (unless read_when_hidden). The saved `enabled` preference is left as it is.
   */
  panel_hidden: boolean
}

/** The user-facing part of the state, mirrored in Orca settings. */
export type SyncedState = Omit<VoiceState, 'last_hash' | 'panel_hidden' | 'quiet_until' | 'disabled_voices' | 'piper_voices'>
export type ToggleKey = 'enabled' | 'opencode_integration' | 'mute_background'

/** State key → Orca setting key. */
export const SETTING_KEYS: { [K in keyof SyncedState]: string } = {
  record_history: 'recordHistory',
  enabled: 'enabled',
  voice: 'voice',
  rate: 'rate',
  volume: 'volume',
  mute_background: 'muteBackground',
  opencode_integration: 'opencodeIntegration',
  focused_workspace_only: 'focusedWorkspaceOnly',
  read_links_and_ids: 'readLinksAndIds',
  announce_workspace: 'announceWorkspace',
  read_when_hidden: 'readWhenSidebarHidden',
  read_tables: 'readTables',
  read_technical_output: 'readTechnicalOutput',
  workspace_voices: 'workspaceVoices',
  keep_neutts_warm: 'keepNeuttsWarm'
}
export const SYNCED_KEYS = Object.keys(SETTING_KEYS) as (keyof SyncedState)[]

// Orca imports the worker from the installed plugin folder, so this resolves for any install.
const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const BUNDLED_VOICE_DIR = join(PLUGIN_ROOT, 'voice')
const BUNDLED_OPENCODE_PLUGIN = join(PLUGIN_ROOT, 'opencode', 'agent-voice.js')
const VOICE_SCRIPTS = ['speak_response.py', 'store.py', 'transcripts.py', 'technical.py', 'player.py', 'engines.py', 'piper_synth.py', 'local_voices.py', 'kokoro_synth.py', 'kokoro_timed.py', 'neutts_synth.py', 'samples.py', 'voice.py', 'timing.py', 'playqueue.py', 'workspace_voices.py']

export const ALLOWED_RATES = new Set([
  '-25%', '-15%', '-5%', '+0%', '+5%', '+15%', '+25%', '+32%', '+50%', '+64%', '+75%', '+100%', '+153%'
])
export const DEFAULT_STATE: VoiceState = {
  record_history: true,
  enabled: true,
  voice: DEFAULT_VOICE,
  rate: '-5%',
  volume: 100,
  mute_background: true,
  opencode_integration: false,
  focused_workspace_only: true,
  read_links_and_ids: false,
  announce_workspace: true,
  read_when_hidden: false,
  read_tables: false,
  read_technical_output: false,
  workspace_voices: false,
  keep_neutts_warm: false,
  disabled_voices: [],
  piper_voices: [],
  last_hash: '',
  quiet_until: 0,
  panel_hidden: false
}

/**
 * Where state and the scripts live when the voiceDir setting is empty. Orca installs each
 * plugin version into a new `<orca>/plugins/<key>/<hash>/` folder, so state kept there would be
 * lost on every update; use Orca's stable `<orca>/plugins-data/<key>/voice` instead. A checkout
 * loaded for development keeps using its own voice folder.
 */
export function defaultVoiceDir(pluginRoot = PLUGIN_ROOT): string {
  const keyDir = dirname(resolve(pluginRoot))
  const pluginsDir = dirname(keyDir)
  if (basename(pluginsDir) !== 'plugins') return BUNDLED_VOICE_DIR
  return join(dirname(pluginsDir), 'plugins-data', basename(keyDir), 'voice')
}

export const statePath = (voiceDir: string) => join(voiceDir, '.voice-state')
export const historyPath = (voiceDir: string) => join(voiceDir, '.voice-history.json')
export const workspaceVoicesPath = (voiceDir: string) => join(voiceDir, '.voice-workspaces.json')
export const focusedWorkspacePath = (voiceDir: string) => join(voiceDir, '.voice-focused-workspace')

function processAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function readStatusFile(path: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : { phase: 'idle' }
  } catch {
    return { phase: 'idle' }
  }
}

const BUSY_PHASES = new Set(['loading', 'playing', 'installing', 'downloading'])

/** A busy status only counts while its process is alive, so a crash never leaves a spinner. */
function settled(status: Record<string, unknown>): Record<string, unknown> {
  return BUSY_PHASES.has(String(status.phase)) && !processAlive(status.pid) ? { phase: 'idle' } : status
}

/** Replies waiting their turn (`.voice-queue.json`), oldest first; previews only with Save history on. */
export function readQueue(voiceDir: string, withPreviews: boolean, now = Date.now()): QueuedReply[] {
  let entries: unknown = []
  try {
    entries = (JSON.parse(readFileSync(join(voiceDir, '.voice-queue.json'), 'utf8')) as { entries?: unknown }).entries
  } catch {
    return []
  }
  if (!Array.isArray(entries)) return []
  const queue: QueuedReply[] = []
  for (const raw of entries as Record<string, unknown>[]) {
    if (!raw || typeof raw !== 'object' || raw.playing || typeof raw.id !== 'string') continue
    // The same pruning as the Python side: a dead worker, or one that never started.
    if (raw.pid != null ? !processAlive(raw.pid) : now / 1000 - Number(raw.time ?? 0) > 60) continue
    const entry: QueuedReply = { id: raw.id, preview: withPreviews && typeof raw.preview === 'string' ? raw.preview : '' }
    if (typeof raw.workspace === 'string' && raw.workspace) entry.workspace = raw.workspace
    if (typeof raw.agent === 'string' && raw.agent) entry.agent = raw.agent
    if (raw.held === true) entry.held = true
    queue.push(entry)
  }
  return queue
}

/** Current playback and Piper setup progress, as published by the Python side. */
export function readVoiceStatus(voiceDir: string): VoiceStatus {
  const playback = settled(readStatusFile(join(voiceDir, '.voice-status.json'))) as PlaybackStatus
  const privateMode = !readVoiceState(voiceDir).record_history
  if (privateMode) {
    delete playback.wordIndex
    delete playback.lines
    delete playback.preview
  }
  playback.queue = readQueue(voiceDir, !privateMode)
  playback.queued = playback.queue.length
  return {
    playback,
    setup: settled(readStatusFile(join(voiceDir, '.voice-setup.json'))) as SetupStatus
  }
}

/** Returns the valid value for `key`, or undefined when `value` is missing or invalid. */
export function validValue<K extends keyof SyncedState>(key: K, value: unknown): SyncedState[K] | undefined {
  switch (key) {
    case 'voice':
      return (typeof value === 'string' && value.trim() ? value.trim() : undefined) as SyncedState[K] | undefined
    case 'rate':
      return (typeof value === 'string' && ALLOWED_RATES.has(value) ? value : undefined) as SyncedState[K] | undefined
    case 'volume': {
      const n = typeof value === 'number' ? value : Number.NaN
      return (Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : undefined) as
        | SyncedState[K]
        | undefined
    }
    default:
      return (typeof value === 'boolean' ? value : undefined) as SyncedState[K] | undefined
  }
}

let stateCache: { key: string; state: VoiceState } | null = null

/**
 * The state file, parsed. It is read on every activity update and voice-library check, so the
 * parsed result is kept until the file's path, modification time or size changes.
 */
export function readVoiceState(voiceDir: string): VoiceState {
  const path = statePath(voiceDir)
  let key = ''
  try {
    const info = statSync(path)
    key = `${path}\0${info.mtimeMs}\0${info.size}`
  } catch {
    // Missing: parse (to defaults) and do not cache.
  }
  if (!key || stateCache?.key !== key) {
    const state = parseVoiceState(path)
    stateCache = key ? { key, state } : null
    return copyState(state)
  }
  return copyState(stateCache.state)
}

/** Callers may change what they get back; the cached copy must stay as read. */
function copyState(state: VoiceState): VoiceState {
  return { ...state, disabled_voices: [...state.disabled_voices], piper_voices: [...state.piper_voices] }
}

function parseVoiceState(path: string): VoiceState {
  let raw: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>
  } catch {
    // Missing or corrupt state falls back to defaults.
  }
  // Before 1.26.0 this was the reverse switch. The Python side drops the old key on its next write.
  if (typeof raw.read_technical_output !== 'boolean' && typeof raw.skip_technical_output === 'boolean') {
    raw.read_technical_output = !raw.skip_technical_output
  }
  const state: VoiceState = {
    ...DEFAULT_STATE,
    disabled_voices: Array.isArray(raw.disabled_voices)
      ? [...new Set(raw.disabled_voices.filter((id): id is string => typeof id === 'string' && id.length <= 200))]
      : [],
    piper_voices: Array.isArray(raw.piper_voices) ? raw.piper_voices.filter(isPiperCatalogVoice) : [],
    last_hash: typeof raw.last_hash === 'string' ? raw.last_hash : '',
    quiet_until: typeof raw.quiet_until === 'number' && Number.isFinite(raw.quiet_until) ? raw.quiet_until : 0,
    panel_hidden: raw.panel_hidden === true
  }
  for (const key of SYNCED_KEYS) {
    const value = validValue(key, raw[key])
    if (value !== undefined) (state as Record<string, unknown>)[key] = value
  }
  return state
}

export function pickSynced(state: VoiceState): SyncedState {
  const {
    last_hash: _ignored, panel_hidden: _worker, quiet_until: _quiet,
    disabled_voices: _disabled, piper_voices: _piper, ...synced
  } = state
  return synced
}

/** Known workspaces and their voices, or undefined while the setting is off. */
export function readWorkspaceVoices(voiceDir: string, state = readVoiceState(voiceDir)): WorkspaceVoice[] | undefined {
  if (!state.workspace_voices) return undefined
  try {
    return parseWorkspaceVoices(JSON.parse(readFileSync(workspaceVoicesPath(voiceDir), 'utf8')))
  } catch {
    return []
  }
}

/** A Piper voice is already downloaded (other engines have nothing to download per voice). */
export function voiceDownloaded(voiceDir: string, voice: string): boolean {
  if (!isLocal(voice)) return true
  const model = join(voiceDir, 'piper', 'voices', `${voice.slice(PIPER_PREFIX.length)}.onnx`)
  return existsSync(model) && existsSync(`${model}.json`)
}

// --- Python bridge --------------------------------------------------------------------------

export function pythonFor(voiceDir: string): string {
  const venv =
    process.platform === 'win32'
      ? join(voiceDir, '.venv', 'Scripts', 'python.exe')
      : join(voiceDir, '.venv', 'bin', 'python')
  if (existsSync(venv)) return venv
  return process.platform === 'win32' ? 'python' : 'python3'
}

export type PythonResult = { code: number | null; stdout: string }

/** Runs speak_response.py without blocking the worker. Rejects only when Python cannot start. */
export function runSpeakScript(
  voiceDir: string,
  args: string[],
  options: { input?: string; timeoutMs?: number } = {}
): Promise<PythonResult> {
  const script = join(voiceDir, 'speak_response.py')
  if (!existsSync(script)) return Promise.reject(new Error(`speak_response.py not found at ${script}`))
  return new Promise((resolvePromise, reject) => {
    const child = spawn(pythonFor(voiceDir), ['-B', script, ...args], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true
    })
    let stdout = ''
    const timer = setTimeout(() => child.kill(), options.timeoutMs ?? 8000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => (stdout += chunk))
    child.stdin.on('error', () => {})
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolvePromise({ code, stdout: stdout.trim() })
    })
    child.stdin.end(options.input ?? '')
  })
}

async function runChecked(voiceDir: string, args: string[], input?: string): Promise<string> {
  const result = await runSpeakScript(voiceDir, args, { input, timeoutMs: 5000 })
  if (result.code !== 0) throw new Error(`speak_response.py ${args[0]} exited with code ${result.code ?? 'unknown'}`)
  return result.stdout
}

/** Merges `patch` into `.voice-state` under the shared lock. `last_hash` is never overwritten. */
export async function writeVoiceState(voiceDir: string, patch: Partial<Omit<VoiceState, 'last_hash'>>): Promise<void> {
  await runChecked(voiceDir, ['--write-state'], JSON.stringify(patch))
}

export async function toggleVoiceState(voiceDir: string, key: ToggleKey): Promise<VoiceState> {
  await runChecked(voiceDir, ['--toggle-state'], JSON.stringify({ key }))
  return readVoiceState(voiceDir)
}

/**
 * Pause or resume the current read by writing `.voice-pause` here, exactly as
 * `speak_response.py --pause/--resume` (player.pause/resume) would, without starting Python
 * (~0.1 s) first: the playback worker polls the flag every 20 ms and silences at once.
 */
export function setPlaybackPaused(voiceDir: string, paused: boolean): SpeakResult {
  const flag = join(voiceDir, '.voice-pause')
  try {
    if (paused) {
      const status = readStatusFile(join(voiceDir, '.voice-status.json'))
      const pid = Number(status.pid)
      if (!['loading', 'playing'].includes(String(status.phase)) || !Number.isInteger(pid) || pid <= 0) {
        return { ok: false, message: 'Nothing is playing.' }
      }
      const tmp = `${flag}.${process.pid}.tmp`
      writeFileSync(tmp, String(pid), 'utf8')
      renameSync(tmp, flag)
      return { ok: true, message: 'Paused.' }
    }
    let pid = NaN
    try {
      pid = Number.parseInt(readFileSync(flag, 'utf8').trim(), 10)
    } catch {}
    if (!Number.isInteger(pid)) return { ok: false, message: 'Nothing is paused.' }
    unlinkSync(flag)
    return { ok: true, message: 'Resumed.' }
  } catch (err) {
    return { ok: false, message: String(err instanceof Error ? err.message : err) }
  }
}

/** Stops playback and cancels queued replies. Resolves true when a clip was playing. */
export async function stopPlayback(voiceDir: string, reason: string): Promise<boolean> {
  const reply = await runChecked(voiceDir, ['--stop', '--reason', reason])
  if (reply !== 'stopped' && reply !== 'idle') throw new Error('Playback stop was not confirmed')
  return reply === 'stopped'
}

// --- Files the worker keeps in sync ---------------------------------------------------------

export function writeFileIfChanged(path: string, contents: string): void {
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

export function syncVoiceScripts(voiceDir: string, bundledDir = BUNDLED_VOICE_DIR): void {
  if (resolve(voiceDir) === resolve(bundledDir)) return
  for (const name of VOICE_SCRIPTS) {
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

function openCodePair(voiceDir: string, pluginsDir: string) {
  return [
    { path: join(pluginsDir, 'agent-voice.js'), bytes: readFileSync(BUNDLED_OPENCODE_PLUGIN) },
    { path: join(pluginsDir, 'agent-voice.config.json'), bytes: Buffer.from(`${JSON.stringify({ enabled: true, voiceDir }, null, 2)}\n`) }
  ]
}

type IntegrationFile = ReturnType<typeof openCodePair>[number]

function checkDirectory(dir: string): void {
  if (!isAbsolute(dir) || dir.split(sep).includes('..')) throw new Error('Ambiguous directory')
  for (let path = dir; ; path = dirname(path)) {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error('Linked or invalid directory')
    if (dirname(path) === path) break
  }
}

function matchesInstalledFile({ path, bytes }: IntegrationFile): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
      (process.getuid && stat.uid !== process.getuid()) || stat.size !== bytes.length ||
      !readFileSync(path).equals(bytes)) {
    throw new Error('Modified, linked or foreign OpenCode file')
  }
  return true
}

function installedPair(pair: IntegrationFile[]): boolean {
  checkDirectory(dirname(pair[0].path))
  const [script, config] = pair.map(matchesInstalledFile)
  if (script !== config) throw new Error('Incomplete OpenCode installation')
  return script
}

export function syncOpenCodeIntegration(
  voiceDir: string,
  enabled = false,
  pluginsDir = openCodePluginsDir()
): { installed: boolean; enabled: boolean; pluginPath: string; configPath: string } {
  const pluginPath = join(pluginsDir, 'agent-voice.js')
  const configPath = join(pluginsDir, 'agent-voice.config.json')
  if (enabled) {
    // Never turn a modified or foreign pair into a cleanup candidate on startup.
    const pair = openCodePair(voiceDir, pluginsDir)
    if (!installedPair(pair)) {
      mkdirSync(pluginsDir, { recursive: true })
      checkDirectory(pluginsDir)
      for (const file of pair) writeFileSync(file.path, file.bytes, { flag: 'wx' })
    }
  }
  return { installed: existsSync(pluginPath), enabled, pluginPath, configPath }
}

export function removeOpenCodeIntegration(voiceDir: string, pluginsDir = openCodePluginsDir()) {
  let removed = 0
  try {
    const pair = openCodePair(voiceDir, pluginsDir)
    if (!installedPair(pair)) return { ok: true, message: 'No OpenCode files found.' }
    checkDirectory(voiceDir)
    for (const file of pair) {
      checkDirectory(pluginsDir)
      if (!matchesInstalledFile(file)) throw new Error('File changed during cleanup')
      unlinkSync(file.path)
      removed++
    }
    return { ok: true, message: 'Removed both AgentVoice files from OpenCode.' }
  } catch {
    const reason = removed
      ? 'Partial cleanup. Removed agent-voice.js but could not remove agent-voice.config.json.'
      : 'Skipped OpenCode cleanup. The files are modified, linked, inaccessible or ownership is uncertain.'
    return { ok: false, message: `${reason} Review ${pluginsDir} manually.` }
  }
}

export function readHistory(voiceDir: string): HistoryEntry[] {
  let list: unknown[] = []
  try {
    const raw = JSON.parse(readFileSync(historyPath(voiceDir), 'utf8')) as unknown
    if (Array.isArray(raw)) list = raw
    else if (raw && typeof raw === 'object' && Array.isArray((raw as { entries?: unknown }).entries)) {
      list = (raw as { entries: unknown[] }).entries
    }
  } catch {
    return []
  }
  return list.filter((entry): entry is HistoryEntry => {
    const e = entry as Partial<HistoryEntry> | null
    return (
      !!e &&
      typeof e === 'object' &&
      typeof e.id === 'string' &&
      (e.role === 'user' || e.role === 'assistant') &&
      typeof e.text === 'string' &&
      e.text.trim().length > 0 &&
      !isMachineText(e.text)
    )
  })
}

/**
 * Harness notices delivered as user turns (`<background-result …>`, `<task-notification>`,
 * `<system-reminder>`, slash-command echoes): never something a person typed.
 * Mirrors `store.is_machine_text`.
 */
export function isMachineText(text: string): boolean {
  return /^(?:<[a-z][\w-]*(?:[\s>]|\/>)|Base directory for this skill:|This session is being continued from a previous conversation|──── From:|\[Agent mail\.)/i.test(text.trim())
}

export type Workspace = { id?: string; path: string; name: string }

/** Deepest workspace containing `cwd`, if any. */
export function workspaceFor(cwd: string, workspaces: Workspace[]): Workspace | null {
  if (!cwd) return null
  const dir = resolve(cwd)
  let best: Workspace | null = null
  for (const w of workspaces) {
    if ((dir === w.path || dir.startsWith(w.path.endsWith(sep) ? w.path : w.path + sep)) && (!best || w.path.length > best.path.length)) best = w
  }
  return best
}

/** Name of the deepest workspace containing `cwd`, else the folder's own name. */
export function workspaceName(cwd: string, workspaces: Workspace[]): string {
  if (!cwd) return ''
  return workspaceFor(cwd, workspaces)?.name ?? basename(resolve(cwd))
}

const claudeCwds = new Map<string, string>()

/** Folder of a Claude Code session, from its transcript, for entries saved before `cwd` was. */
export function claudeSessionCwd(sessionID: string, home = homedir()): string {
  if (!/^[0-9a-f-]{36}$/i.test(sessionID)) return ''
  const known = claudeCwds.get(sessionID)
  if (known !== undefined) return known
  let found = ''
  try {
    const root = join(home, '.claude', 'projects')
    for (const project of readdirSync(root)) {
      const file = join(root, project, `${sessionID}.jsonl`)
      if (!existsSync(file)) continue
      const fd = openSync(file, 'r')
      const buffer = Buffer.alloc(256 * 1024)
      const size = readSync(fd, buffer, 0, buffer.length, 0)
      closeSync(fd)
      const head = buffer.subarray(0, size).toString('utf8')
      found = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(head)?.[1] ?? ''
      if (found) found = JSON.parse(`"${found}"`) as string
      break
    }
  } catch {
    found = ''
  }
  claudeCwds.set(sessionID, found)
  return found
}

// The host status event covers terminal panes only. The local CLI also exposes managed chats.
export type OrcaAgent = {
  orcaSessionId: string
  hostId: string
  kind: string
  agent: string
  state: string
  worktreeId: string
  updatedAt: number
  paneKey?: string | null
  lastAssistantMessage?: string | null
  /** Chat title; Orca's bots name their suggestion runs "Look around". */
  title?: string
}

/** True when `agent` from `orca agent list` matches a History entry's sessionID (Orca session ID or paneKey suffix). */
export function matchesOrcaAgent(agent: Pick<OrcaAgent, 'orcaSessionId' | 'paneKey'>, sessionID: string): boolean {
  const target = sessionID.trim().replace(/^orca_session_id:/i, '')
  if (!target) return false
  if (agent.orcaSessionId === target) return true
  const pane = agent.paneKey ?? ''
  return pane === target || pane.endsWith(`:${target}`)
}

/** Orca's "Look around" runs write suggestions for the person, not replies to read aloud. */
export const LOOK_AROUND_TITLE = 'Look around'

/** Agent mail: a message one agent sent another through Orca. */
export function isAgentMail(text: string): boolean {
  return /^──── From:|\[Agent mail\./i.test(text.trim())
}

/** A dispatched worker's completion notice waking the coordinator to report to the user. */
export function isWorkerDoneMail(text: string): boolean {
  return /^(?:────|----) From:[^\n]*\(worker_done\)/i.test(text.trim())
}

type Conversation = {
  orcaSessionId: string
  state?: string
  entries: { kind: string; role?: string; text?: string }[]
}

export function localAgents<T>(args: string[]): Promise<T> {
  const bundled = '/Applications/Orca.app/Contents/Resources/bin/orca'
  const fallback = process.platform === 'linux' && !process.env.ORCA_TERMINAL_HANDLE ? 'orca-ide' : 'orca'
  const cli = process.env.ORCA_CLI_COMMAND || (process.platform === 'darwin' && existsSync(bundled) ? bundled : fallback)
  return new Promise((accept, reject) => {
    execFile(cli, [...args, '--environment', 'local', '--json'],
      { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
        if (!err) {
          try {
            const response = JSON.parse(stdout)
            if (response.result) return accept(response.result as T)
          } catch { /* Do not log CLI output or conversation text. */ }
        }
        reject(new Error('Orca agent CLI unavailable'))
      })
  })
}

/**
 * The prompt that started the latest turn. Agent mail is skipped to find the real prompt (and a
 * dispatched worker's task), but when the latest message came from another agent the turn is
 * marked `fromAgent`: its reply is a message between bots.
 */
export function agentPrompt(entries: Conversation['entries']) {
  let fromAgent = false
  let latest = true
  for (const entry of [...entries].reverse()) {
    if (entry.kind !== 'message' || entry.role !== 'user' || !entry.text) continue
    const text = entry.text.trim()
    if (!text) continue
    if (isAgentMail(text)) {
      if (latest && !isWorkerDoneMail(text)) fromAgent = true
      latest = false
      continue
    }
    if (isMachineText(text)) continue
    const dispatched = /you are a dispatched worker|your task id is: task_/i.test(text)
    const prompt = dispatched ? text.split('=== TASK ===')[1]?.trim() ?? '' : text
    const task = dispatched ? /your task id is:\s*(task_[\w-]+)/i.exec(text)?.[1] : undefined
    return { prompt, dispatched, task, fromAgent }
  }
  return fromAgent ? { prompt: '', dispatched: false, task: undefined, fromAgent } : undefined
}

/** `bot`: a message between bots or a "Look around" run; kept in history, never read aloud. */
export type Turn = { prompt: string; dispatched: boolean; reply: string; bot?: boolean }
type Delivery = (agent: OrcaAgent, turn: Turn) => Promise<void>
export type WorkerRow = {
  dispatchId: string; taskId: string; runId: string; dispatchStatus: string
  projection?: { host?: { id: string }; workspace?: { id: string } }
}
export type TaskRow = { id: string; spec: string; completed_at: string; result: string }

type Cursor = {
  state: string
  preview: string
  prompt?: ReturnType<typeof agentPrompt>
  lastSeen: number
  attempted?: number
}

/** In-memory only. A finished session present at startup is a baseline, never a delivery. */
export class AgentCapture {
  private readonly seen = new Map<string, Cursor>()
  private readonly started = Date.now()
  private ready = false
  private workersReady = false
  private readonly settled = new Set<string>()
  private readonly reported = new Set<string>()

  // A released structured worker can vanish from agent list before its final chat message.
  // Read only the durable task result, never a terminal screen or an entire mailbox.
  async workers(rows: WorkerRow[], tasks: (run: string) => Promise<TaskRow[]>, deliver: Delivery) {
    for (const row of rows.slice().reverse()) {
      if (row.projection?.host?.id !== 'local' || row.dispatchStatus !== 'completed' ||
          this.settled.has(row.dispatchId)) continue
      if (this.workersReady && !this.reported.has(row.taskId)) {
        const task = (await tasks(row.runId)).find(t => t.id === row.taskId)
        if (!task?.result) continue
        const updatedAt = Date.parse(task.completed_at)
        if (updatedAt >= this.started) {
          const result = JSON.parse(task.result)
          if (result.provenance === 'worker_report' && typeof result.body === 'string' && result.body.trim()) {
            await deliver({ orcaSessionId: row.dispatchId, hostId: 'local', kind: 'chat', agent: 'worker',
              state: 'done', worktreeId: row.projection.workspace?.id ?? '', updatedAt },
              { reply: result.body.trim(), prompt: task.spec, dispatched: true, bot: true })
            this.reported.add(row.taskId)
          }
        }
      }
      this.settled.add(row.dispatchId)
    }
    this.workersReady = true
  }

  async scan(agents: OrcaAgent[], read: (id: string) => Promise<Conversation>,
             deliver: Delivery): Promise<void> {
    const now = Date.now()
    for (const [id, cursor] of this.seen) {
      if (now - cursor.lastSeen > 120_000) this.seen.delete(id)
    }
    for (const agent of agents.slice().sort((a, b) => a.updatedAt - b.updatedAt)) {
      const id = agent.orcaSessionId
      if (agent.hostId !== 'local' || typeof id !== 'string' || !/^[a-z0-9_-]+$/i.test(id) || !['chat', 'terminal'].includes(agent.kind)) continue
      const previous = this.seen.get(id)
      const preview = createHash('sha256').update(agent.lastAssistantMessage || '').digest('hex')
      const next: Cursor = { state: agent.state, preview, lastSeen: now }
      if (agent.state !== 'done') {
        // Retain the start prompt for long runs where tools push it past the 100-entry CLI window.
        next.prompt = previous?.state === 'done' ? undefined : previous?.prompt
        next.attempted = previous?.attempted
        if (!next.prompt && agent.state === 'working' && (!next.attempted || now - next.attempted > 30000)) {
          next.attempted = now
          try {
            const chat = await read(id)
            if (chat.orcaSessionId === id && chat.state === 'working') next.prompt = agentPrompt(chat.entries)
          } catch { /* Retry on the next poll. */ }
        }
        this.seen.set(id, next)
        continue
      }
      if (!this.ready || (!previous && !(agent.updatedAt >= this.started)) ||
          (previous?.state === 'done' && agent.updatedAt < this.started) ||
          (previous?.state === 'done' && previous.preview === preview)) {
        this.seen.set(id, next)
        continue
      }
      try {
        const chat = await read(id)
        if (chat.orcaSessionId !== id || chat.state !== 'done') continue
        const last = chat.entries[chat.entries.length - 1]
        if (last?.kind !== 'message' || last.role !== 'assistant' || !last.text?.trim()) continue
        const prompt = agentPrompt(chat.entries) ?? previous?.prompt
        if (!prompt?.task || !this.reported.has(prompt.task)) {
          const bot = agent.title?.trim() === LOOK_AROUND_TITLE || (prompt?.fromAgent ?? false) || isAgentMail(last.text)
          await deliver(agent, { reply: last.text.trim(), prompt: prompt?.prompt ?? '', dispatched: prompt?.dispatched ?? false,
            ...(bot ? { bot } : {}) })
          if (prompt?.task) this.reported.add(prompt.task)
        }
        this.seen.set(id, next)
      } catch {
        // Retry transient reads independently so a sleeping terminal cannot block other chats.
      }
    }
    this.ready = true
  }
}
