import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, statSync, watch, type FSWatcher } from 'node:fs'
import { join, resolve } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { ACTIVITY_KEY, HISTORY_KEY, type Activity, type HistoryEntry, type QuietMode, type SpeakResult, type VoiceStatus } from './protocol'
import { engineOf, isQuiet, needsPreparing, quietLabel } from './panel-model'
import { PIPER_PREFIX, RATES, VOICES, DEFAULT_VOICE, isLocal, voiceLang } from './voices'
import { autoPool } from './workspace-voices'
import {
  PIPER_VOICES_INDEX_SHA256,
  PIPER_VOICES_REVISION,
  parsePiperCatalog,
  searchPiperCatalog,
  type PiperCatalogVoice
} from './piper-catalog'
import {
  AgentCapture,
  localAgents,
  matchesOrcaAgent,
  type OrcaAgent,
  type Turn,
  type WorkerRow,
  type TaskRow,
  SETTING_KEYS,
  defaultVoiceDir,
  SYNCED_KEYS,
  focusedWorkspacePath,
  pickSynced,
  pythonFor,
  historyPath,
  readHistory,
  readVoiceState,
  claudeSessionCwd,
  readVoiceStatus,
  readWorkspaceVoices,
  voiceDownloaded,
  type Workspace,
  workspaceFor,
  workspaceName,
  runSpeakScript,
  setPlaybackPaused,
  statePath,
  stopPlayback,
  removeOpenCodeIntegration,
  syncOpenCodeIntegration,
  syncVoiceScripts,
  toggleVoiceState,
  validValue,
  writeFileIfChanged,
  writeVoiceState,
  type SyncedState,
  type VoiceState
} from './state'

export * from './state'

const TOGGLE_HOTKEY = process.platform === 'darwin' ? 'Cmd+Alt+V' : 'Ctrl+Alt+V'
const PIPER_CATALOG_URL = `https://huggingface.co/rhasspy/piper-voices/raw/${PIPER_VOICES_REVISION}/voices.json`
let piperCatalog: Promise<PiperCatalogVoice[]> | null = null

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** What went wrong fetching the Piper catalog, in words that say what to do next. */
function catalogProblem(error: unknown): string {
  const text = errorText(error)
  if (/timeout|aborted/i.test(text)) return 'The Piper catalog took too long to answer. Check your connection and search again.'
  if (/HTTP \d+/.test(text)) return `The Piper catalog (Hugging Face) is unavailable right now (${/HTTP \d+/.exec(text)?.[0]}). Try again in a few minutes.`
  if (/fetch failed|ENOTFOUND|ECONN|network/i.test(text)) return 'Could not reach the Piper catalog. Check that you are online, then search again.'
  return `The Piper catalog could not be read (${text}). Try again later; voices already added keep working.`
}

async function officialPiperCatalog(): Promise<PiperCatalogVoice[]> {
  if (!piperCatalog) {
    piperCatalog = (async () => {
      const response = await fetch(PIPER_CATALOG_URL, { signal: AbortSignal.timeout(20_000) })
      if (!response.ok) throw new Error(`Catalog request returned HTTP ${response.status}`)
      const body = await response.text()
      if (body.length > 25_000_000) throw new Error('Catalog response was unexpectedly large')
      const digest = createHash('sha256').update(body, 'utf8').digest('hex')
      if (digest !== PIPER_VOICES_INDEX_SHA256) throw new Error('Catalog checksum mismatch')
      const voices = parsePiperCatalog(JSON.parse(body) as unknown)
      if (!voices.length) throw new Error('The official catalog contained no usable voices')
      return voices
    })().catch((error) => {
      piperCatalog = null
      throw error
    })
  }
  return piperCatalog
}

/** The name the panel shows: "HFC", "Andrew". Unknown ids fall back to the speaker part. */
export function voiceDisplayName(voice: string): string {
  if (voice.startsWith('system:')) return voice.slice(7)
  if (voice.startsWith('kokoro:')) return voice.slice(10).replace(/^./, c => c.toUpperCase())
  if (voice.startsWith('neutts:')) return voice.slice(7).replace(/^./, c => c.toUpperCase())
  const known = VOICES.find((v) => v.id === voice)
  if (known) return known.label
  if (isLocal(voice)) return voice.slice(PIPER_PREFIX.length).split('-')[1] ?? voice // piper:<lang>-<speaker>-<quality>
  return (voice.split('-').pop() ?? voice).replace(/(Multilingual)?Neural$/i, '')
}

/** "1.32x" for the speeds the panel offers, else the raw value. */
export function speedLabel(rate: string): string {
  return RATES.find((r) => r.value === rate)?.label ?? rate
}

function sameSynced(a: SyncedState, b: SyncedState): boolean {
  return SYNCED_KEYS.every((key) => a[key] === b[key])
}

async function getVoiceDir(orca: OrcaWorkerApi): Promise<string> {
  const configured = await orca.settings.get('voiceDir')
  return typeof configured === 'string' && configured.trim() ? configured.trim() : defaultVoiceDir()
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

/** Automatic reading is on right now. The saved `enabled` preference is never changed by this. */
export function autoReadActive(state: SyncedState, panelVisible: boolean, quiet = false): boolean {
  return state.enabled && !quiet && (panelVisible || state.read_when_hidden)
}

type BarIcon = 'bot' | 'pause' | 'play' | 'stop' | 'download' | 'warning'
type BarTone = 'neutral' | 'accent' | 'warning'
export type BarItem = { id: string; text: string; icon: BarIcon; tone: BarTone; tooltip: string; visible?: boolean }

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}\u2026` : clean
}

/**
 * The single status bar item (plus a stop button shown only while reading), from the state in
 * effect. Orca fixes an item's command in the manifest, so its command
 * (agent-voice.status-action) acts by state: pause, resume, open the panel, end quiet mode, or
 * toggle auto-read.
 */
export function statusBarView(state: SyncedState, panelVisible: boolean, status: VoiceStatus, quietUntil = 0, now = Date.now()):
  { main: BarItem; stop: BarItem } {
  const quiet = quietLabel(quietUntil, now)
  const on = autoReadActive(state, panelVisible)
  const playback = status.playback
  const setup = status.setup
  const queued = playback.queued ?? playback.queue?.length ?? 0
  const more = queued > 0 ? ` +${queued}` : ''
  const what = playback.label || playback.workspace || ''
  const reading = playback.phase !== 'idle'
  let main: BarItem
  if (setup.phase === 'installing' || setup.phase === 'downloading') {
    const pct = setup.phase === 'downloading' && typeof setup.progress === 'number' ? ` ${Math.round(setup.progress * 100)}%` : ''
    main = { id: 'agent-voice-toggle', text: `Setting up voice${pct}`, icon: 'download', tone: 'warning',
      tooltip: 'Setting up the voice' }
  } else if (setup.phase === 'error' && !reading) {
    main = { id: 'agent-voice-toggle', text: clip(setup.message || 'Voice setup failed', 24), icon: 'warning', tone: 'warning',
      tooltip: 'Voice setup failed' }
  } else if (playback.phase === 'loading') {
    main = { id: 'agent-voice-toggle', text: `${clip(what || 'Preparing', 16)}${more}`, icon: 'pause', tone: 'accent',
      tooltip: 'Preparing to read' }
  } else if (playback.phase === 'playing' && playback.paused) {
    main = { id: 'agent-voice-toggle', text: `Paused${more}`, icon: 'play', tone: 'neutral',
      tooltip: 'Paused. Click to resume' }
  } else if (playback.phase === 'playing') {
    main = { id: 'agent-voice-toggle', text: `${clip(what || 'Reading', 16)}${more}`, icon: 'pause', tone: 'accent',
      tooltip: 'Reading. Click to pause' }
  } else if (quiet) {
    main = { id: 'agent-voice-toggle', text: 'Quiet', icon: 'bot', tone: 'neutral', tooltip: quiet }
  } else if (on) {
    main = { id: 'agent-voice-toggle', text: '', icon: 'bot', tone: 'neutral',
      tooltip: 'Read agent replies aloud: ON' }
  } else {
    main = { id: 'agent-voice-toggle', text: 'Off', icon: 'bot', tone: 'neutral',
      tooltip: 'Read agent replies aloud: OFF' }
  }
  const stop: BarItem = { id: 'agent-voice-stop', text: '', icon: 'stop', tone: 'neutral', visible: reading,
    tooltip: 'Stop reading' }
  return { main, stop }
}

const barShown = new Map<string, string>()

/** Updates the status bar items when what they show changed. */
async function refreshStatusBar(orca: OrcaWorkerApi, state: SyncedState, panelVisible = panel?.visible ?? true,
  status: VoiceStatus | null = null): Promise<void> {
  const dir = active?.dir ?? defaultVoiceDir()
  const view = statusBarView(state, panelVisible, status ?? readVoiceStatus(dir), readVoiceState(dir).quiet_until)
  for (const item of [view.main, view.stop]) {
    const json = JSON.stringify(item)
    if (barShown.get(item.id) === json) continue
    barShown.set(item.id, json)
    try {
      await orca.host.call('statusBar.update', item)
    } catch (err) {
      barShown.delete(item.id)
      throw err
    }
  }
}

/** Heartbeat timings; tests shorten them. */
export const PANEL_TIMING = {
  /** No heartbeat for this long: the panel page was closed (sidebar hidden or another tab). */
  silenceMs: 6000,
  /** A hide report waits this long for a show, so a quick tab switch does not flap. */
  hideDebounceMs: 300
}

/**
 * Whether the AgentVoice panel is showing. Orca closes a hidden panel's page without notice,
 * so the panel's heartbeat is the signal. Visible until the first report after the worker
 * starts (a restart never drops a reply while the panel is open), then hidden after a missed
 * heartbeat or a debounced hide report.
 */
export class PanelVisibility {
  private shown = true
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly changed: (visible: boolean) => void) {}

  get visible(): boolean {
    return this.shown
  }

  report(visible: boolean): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.set(false)
    }, visible ? PANEL_TIMING.silenceMs : PANEL_TIMING.hideDebounceMs)
    this.timer.unref?.()
    if (visible) this.set(true)
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private set(visible: boolean): void {
    if (visible === this.shown) return
    this.shown = visible
    this.changed(visible)
  }
}

function startTestVoice(voiceDir: string): SpeakResult {
  const script = join(voiceDir, 'voice.py')
  if (!existsSync(script)) return { ok: false, message: `voice.py not found at ${script}` }
  const python = pythonFor(voiceDir)
  try {
    const child = spawn(python, [script, 'test'], { detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', () => {})
    child.unref()
  } catch (err) {
    return { ok: false, message: `Could not start test voice: ${String(err)}` }
  }
  const state = readVoiceState(voiceDir)
  return { ok: true, message: `Reading the test line with ${voiceDisplayName(state.voice)} at ${speedLabel(state.rate)}.` }
}

/** The sentence rows a read of history entry `id` would publish, from the same Python cleanup and split. */
export async function entryTranscript(voiceDir: string, id: unknown): Promise<{ ok: boolean; message: string; lines: string[] }> {
  const entry = typeof id === 'string' ? id.trim() : ''
  if (!entry) return { ok: false, message: 'No message selected.', lines: [] }
  try {
    const result = await runSpeakScript(voiceDir, ['--transcript', entry])
    const parsed = JSON.parse(result.stdout) as { ok?: unknown; message?: unknown; lines?: unknown }
    const lines = Array.isArray(parsed.lines) ? parsed.lines.filter((line): line is string => typeof line === 'string') : []
    return { ok: parsed.ok === true && lines.length > 0, message: String(parsed.message ?? ''), lines }
  } catch {
    return { ok: false, message: 'Could not prepare that message.', lines: [] }
  }
}

/** Longest text `voice.speakText` accepts, in characters. */
export const SPEAK_TEXT_LIMIT = 20_000

async function speakText(voiceDir: string, text: string, label: string): Promise<SpeakResult> {
  try {
    const result = await runSpeakScript(voiceDir, ['--speak-text', ...(label ? ['--label=' + label] : [])], { input: text })
    return { ok: result.code === 0, message: result.stdout || 'Could not read that text.' }
  } catch (err) {
    return { ok: false, message: String(err instanceof Error ? err.message : err) }
  }
}

async function speak(voiceDir: string, args: string[], fallback: string): Promise<SpeakResult> {
  try {
    const result = await runSpeakScript(voiceDir, args)
    return { ok: result.code === 0, message: result.stdout || fallback }
  } catch (err) {
    return { ok: false, message: String(err instanceof Error ? err.message : err) }
  }
}

/** Ends the "Keep NeuTTS warm" helper. Longer than usual: it may be waiting for one that is starting. */
async function stopNeuttsHelper(voiceDir: string): Promise<void> {
  await runSpeakScript(voiceDir, ['--stop-neutts-daemon'], { timeoutMs: 15_000 }).catch(() => undefined)
}

/**
 * Keeps Orca settings and `.voice-state` in step. The file is the source of truth for the
 * Python hooks and the voice.py CLI; settings drive the panel. Each run compares both sides
 * with the values they last agreed on, so a change from either side wins without races.
 */
class StateSync {
  private voiceDir = ''
  private agreed: SyncedState | null = null
  private applied: SyncedState | null = null
  private watcher: FSWatcher | null = null
  private debounce: ReturnType<typeof setTimeout> | null = null
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly orca: OrcaWorkerApi) {}

  get dir(): string {
    return this.voiceDir || defaultVoiceDir()
  }

  get current(): SyncedState | null {
    return this.agreed
  }

  /** Serializes every reconcile so two events never interleave their reads and writes. */
  schedule(): Promise<void> {
    const run = this.queue.then(() => this.reconcile())
    this.queue = run.catch((err) => this.orca.log(`settings sync error: ${String(err)}`))
    return run
  }

  /** Runs `task` in the same serial queue as reconcile. */
  run<T>(task: (dir: string) => Promise<T>): Promise<T> {
    const run = this.queue.then(() => task(this.dir))
    this.queue = run.catch((err) => this.orca.log(`settings sync error: ${String(err)}`))
    return run
  }

  prepareUninstall(): Promise<SpeakResult> {
    const run = this.queue.then(async () => {
      const restart = 'Restart OpenCode to unload the integration.'
      const dir = this.dir
      if (dir !== await getVoiceDir(this.orca)) {
        return { ok: false, message: 'The voice folder changed. Retry cleanup after settings sync.' }
      }
      const failures: string[] = []
      const disabled = { enabled: false, opencode_integration: false, keep_neutts_warm: false }
      try {
        await writeVoiceState(dir, disabled)
        const state = readVoiceState(dir)
        if (state.enabled || state.opencode_integration || state.keep_neutts_warm) throw new Error('Settings did not persist')
      } catch {
        failures.push('Could not disable readback and OpenCode in the voice folder.')
      }
      for (const key of ['enabled', 'opencodeIntegration', 'keepNeuttsWarm']) {
        try {
          await this.orca.settings.set(key, false)
          if (await this.orca.settings.get(key) !== false) throw new Error('Setting did not persist')
        } catch {
          failures.push(`Could not turn off ${key} in Orca.`)
        }
      }
      try {
        await stopPlayback(dir, 'uninstall cleanup')
      } catch {
        failures.push('Could not confirm playback stopped.')
      }
      await stopNeuttsHelper(dir)
      if (failures.length) {
        return { ok: false, message: `Partial cleanup. ${failures.join(' ')} OpenCode files retained. Retry cleanup. ${restart}` }
      }
      const result = removeOpenCodeIntegration(dir)
      return { ok: result.ok, message: `Automatic readback and OpenCode integration disabled. ${result.message} ${restart}` }
    })
    this.queue = run.catch(err => this.orca.log(`Cleanup failed: ${String(err)}`))
    return run
  }

  dispose(): void {
    if (this.debounce) clearTimeout(this.debounce)
    this.watcher?.close()
    this.watcher = null
  }

  private async reconcile(): Promise<void> {
    const dir = await getVoiceDir(this.orca)
    if (dir !== this.voiceDir) await this.switchDir(dir)

    const fileExists = existsSync(statePath(dir))
    const file = pickSynced(readVoiceState(dir))
    const raw = await this.orca.settings.get()
    const fromSettings = {} as Record<keyof SyncedState, unknown>
    for (const key of SYNCED_KEYS) fromSettings[key] = validValue(key, raw[SETTING_KEYS[key]]) ?? file[key]
    const settings = fromSettings as SyncedState

    // On first run the file wins, unless there is no file yet (new install).
    const base = this.agreed ?? (fileExists ? settings : file)
    const merged = {} as Record<keyof SyncedState, unknown>
    for (const key of SYNCED_KEYS) merged[key] = settings[key] !== base[key] ? settings[key] : file[key]
    const next = merged as SyncedState

    const filePatch: Partial<SyncedState> = {}
    for (const key of SYNCED_KEYS) {
      if (!fileExists || next[key] !== file[key]) (filePatch as Record<string, unknown>)[key] = next[key]
    }
    if (Object.keys(filePatch).length > 0) await writeVoiceState(dir, filePatch)
    // Choosing a voice as the main voice turns it back on in the voice library.
    const disabled = readVoiceState(dir).disabled_voices
    if (disabled.includes(next.voice)) {
      await writeVoiceState(dir, { disabled_voices: disabled.filter((voice) => voice !== next.voice) })
    }
    this.agreed = next

    for (const key of SYNCED_KEYS) {
      if (raw[SETTING_KEYS[key]] !== next[key]) await this.orca.settings.set(SETTING_KEYS[key], next[key])
    }
    await this.apply(next)
  }

  private async switchDir(dir: string): Promise<void> {
    this.dispose()
    this.voiceDir = dir
    this.agreed = null
    this.applied = null
    try {
      syncVoiceScripts(dir)
    } catch (err) {
      this.orca.log(`Voice scripts sync error: ${String(err)}`)
    }
    try {
      // The file is replaced by rename, so watch the folder rather than the file.
      this.watcher = watch(dir, (_event, name) => {
        if (name && name !== '.voice-state') return
        if (this.debounce) clearTimeout(this.debounce)
        this.debounce = setTimeout(() => void this.schedule(), 150)
      })
      this.watcher.on('error', () => this.dispose())
    } catch (err) {
      this.orca.log(`Cannot watch ${dir}: ${String(err)}`)
    }
  }

  /** Side effects of a state change. Skipped when nothing user-facing changed. */
  private async apply(next: SyncedState): Promise<void> {
    const previous = this.applied
    if (previous && sameSynced(previous, next)) return
    this.applied = next
    if (!next.enabled && (previous?.enabled ?? true)) await stopPlayback(this.voiceDir, 'readback turned off').catch(() => false)
    if (previous !== null && needsPreparing(next.voice) && next.voice !== previous.voice) {
      // Install the runtime and download the voice when the user picks it, never on activation.
      feed?.pickVoice(next.voice)
      void runSpeakScript(this.voiceDir, ['--prepare'], { timeoutMs: 15 * 60_000 }).catch((err) =>
        this.orca.log(`Voice setup error: ${String(err)}`)
      )
    }
    if (previous?.keep_neutts_warm && !next.keep_neutts_warm) {
      void stopNeuttsHelper(this.voiceDir)
    } else if (previous && !previous.keep_neutts_warm && next.keep_neutts_warm && next.voice.startsWith('neutts:')) {
      void runSpeakScript(this.voiceDir, ['--warm-neutts'], { timeoutMs: 15 * 60_000 }).catch((err) =>
        this.orca.log(`NeuTTS warm-up error: ${String(err)}`)
      )
    }
    await refreshStatusBar(this.orca, next)
    feed?.nudge()
    voicesByWorkspace?.nudge(previous !== null)
    if (next.opencode_integration) {
      try {
        syncOpenCodeIntegration(this.voiceDir, true)
      } catch (err) {
        this.orca.log(`OpenCode integration sync error: ${String(err)}`)
      }
    } else if (previous === null || previous.opencode_integration) {
      // Also on startup: the setting may have been turned off while the plugin was not running.
      const removed = removeOpenCodeIntegration(this.voiceDir)
      if (!removed.ok && previous) this.orca.log(`OpenCode integration removal error: ${removed.message}`)
    }
    // The focused workspace mutes other workspaces, and spares it the spoken workspace intro.
    const focusNeeded = (state: SyncedState | null | undefined) => !!state && (state.focused_workspace_only || state.announce_workspace)
    if (focusNeeded(next) && !focusNeeded(previous)) {
      await refreshFocusedWorkspace(this.orca, this.voiceDir).catch((err) =>
        this.orca.log(`Focused workspace sync error: ${String(err)}`)
      )
    }
  }
}

/** Backup check; file-change events do the real work (and the grace periods below end on it). */
const TICK_MS = 2000
const WATCHED = new Set(['.voice-status.json', '.voice-setup.json', '.voice-history.json', '.voice-queue.json', '.voice-workspaces.json'])
const REQUEST_GRACE_MS = 6000
const PICK_GRACE_MS = 5000

/**
 * Publishes playback and setup progress to plugin storage, where the panel's `storage` atom
 * picks it up. All timing lives here, so the panel needs no timers of its own.
 */
class ActivityFeed {
  private timer: ReturnType<typeof setInterval> | null = null
  private requested: { entry: string | null; at: number } | null = null
  private picked: { voice: string; at: number } | null = null
  private published = ''
  private historyStamp = ''
  private historyBusy = false
  extraVoices: NonNullable<Activity['extraVoices']> = []
  discovering: Promise<void> | null = null

  private listener: { dispose(): void } | null = null
  private watcher: FSWatcher | null = null
  private watchedDir = ''
  private soon: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly orca: OrcaWorkerApi,
    private readonly dir: () => string
  ) {}

  discover(): Promise<void> {
    const dir = this.dir()
    const run = (async () => {
      try {
        const result = await runSpeakScript(dir, ['--voices'], { timeoutMs: 20000 })
        if (dir !== this.dir() || !this.timer) return
        const voices = JSON.parse(result.stdout)
        if (Array.isArray(voices)) this.extraVoices = voices
        voicesByWorkspace?.nudge() // system and Kokoro voices can be given out now
        await this.tick()
      } catch (err) {
        this.orca.log(`Voice discovery failed: ${String(err)}`)
      }
    })()
    this.discovering = run
    return run
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS)
    this.timer.unref?.() // never the only thing keeping a process alive (tests, shutdown)
    this.watchDir()
    this.listener = this.orca.storage.onDidChange((change) => {
      if (change.key === ACTIVITY_KEY) void this.adoptPanelWrite()
    })
    void this.tick()
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    if (this.soon) clearTimeout(this.soon)
    this.watcher?.close()
    this.watcher = null
    this.listener?.dispose()
    this.listener = null
  }

  /**
   * The panel writes the same key for instant feedback (a click, a voice pick). Take over what
   * it asked for, so the grace periods here decide when it ends, then publish again.
   */
  private async adoptPanelWrite(): Promise<void> {
    let value: Partial<Activity> | null = null
    try {
      value = (await this.orca.storage.get(ACTIVITY_KEY)) as Partial<Activity> | null
    } catch {
      return
    }
    if (!value || JSON.stringify(value) === this.published) return
    if (value.requested && !this.requested) this.request(value.requested.entry ?? null)
    if (value.preparingVoice && this.picked?.voice !== value.preparingVoice) this.pickVoice(value.preparingVoice)
    this.published = ''
    void this.tick()
  }

  /** A read was just asked for; shown as "Preparing speech…" until it starts or fails. */
  /** Panel visibility and the effective auto-read state, published with the activity. */
  panelState: () => Pick<Activity, 'panelVisible' | 'autoReadActive' | 'quietUntil' | 'workspaceVoices'> = () => ({ panelVisible: true, autoReadActive: true })

  /** Called with every status read, so the status bar follows playback. */
  onStatus: (status: VoiceStatus) => void = () => {}

  /** Publish now (something outside the watched files changed). */
  nudge(): void {
    if (this.timer) void this.tick()
  }

  request(entry: string | null = null): void {
    this.requested = { entry, at: Date.now() }
    void this.tick()
  }

  /** The request ended without starting playback (nothing to read, error). */
  cancelRequest(): void {
    this.requested = null
    void this.tick()
  }

  pickVoice(voice: string): void {
    this.picked = { voice, at: Date.now() }
    void this.tick()
  }

  /** Ticks as soon as the Python side writes status or history: no polling while idle. */
  private watchDir(): void {
    const dir = this.dir()
    if (dir === this.watchedDir && this.watcher) return
    this.watcher?.close()
    this.watcher = null
    this.watchedDir = dir
    try {
      this.watcher = watch(dir, { persistent: false }, (_event, name) => {
        // Python writes through `<name>.<pid>.tmp` + rename; either name may be reported.
        const file = String(name ?? '')
        if (![...WATCHED].some((w) => file.startsWith(w))) return
        if (this.soon) return
        this.soon = setTimeout(() => {
          this.soon = null
          void this.tick()
        }, 30)
      })
      this.watcher.on('error', () => {
        this.watcher?.close()
        this.watcher = null
      })
    } catch {
      this.watcher = null // the backup check still runs
    }
  }

  /** Publishes recent history whenever `.voice-history.json` changes, so the panel list stays current. */
  async refreshHistory(): Promise<void> {
    while (this.historyBusy) await new Promise((resolve) => setTimeout(resolve, 10))
    this.historyStamp = ''
    await this.publishHistory(true)
  }

  private async publishHistory(strict = false): Promise<void> {
    if (this.historyBusy) return
    let stamp = 'missing'
    try {
      const info = statSync(historyPath(this.dir()))
      stamp = `${info.mtimeMs}:${info.size}`
    } catch {
      // no history yet
    }
    if (stamp === this.historyStamp) return
    this.historyBusy = true
    try {
      await this.orca.storage.set(HISTORY_KEY, { entries: await labelledHistory(this.orca, this.dir()) })
      this.historyStamp = stamp
      voicesByWorkspace?.nudge() // a reply may be from a workspace not listed yet
    } catch (err) {
      if (strict) throw err
      this.orca.log(`History publish error: ${String(err)}`)
    } finally {
      this.historyBusy = false
    }
  }

  private async tick(): Promise<void> {
    this.watchDir()
    void this.publishHistory()
    const now = Date.now()
    const status = readVoiceStatus(this.dir())
    const busy = status.playback.phase !== 'idle'
    // Done once the requested read starts playing, or if it never starts within the grace period.
    if (this.requested) {
      const started = busy && (this.requested.entry === null || status.playback.entry === this.requested.entry)
      if (started || now - this.requested.at > REQUEST_GRACE_MS) this.requested = null
    }
    if (this.picked) {
      const setupBusy = status.setup.phase !== 'idle' && status.setup.voice === this.picked.voice
      if (setupBusy || now - this.picked.at > PICK_GRACE_MS) this.picked = null
    }
    const saved = readVoiceState(this.dir())
    const activity: Activity = {
      ...status,
      requested: this.requested ? { entry: this.requested.entry } : null,
      preparingVoice: this.picked?.voice ?? null,
      extraVoices: [
        ...this.extraVoices,
        ...saved.piper_voices.map((voice) => ({ ...voice, id: PIPER_PREFIX + voice.id, engine: 'piper' as const }))
      ],
      disabledVoices: saved.disabled_voices,
      platform: process.platform,
      ...this.panelState()
    }
    this.onStatus(status)
    const json = JSON.stringify(activity)
    if (json === this.published) return
    this.published = json
    try {
      await this.orca.storage.set(ACTIVITY_KEY, activity)
    } catch (err) {
      this.published = ''
      this.orca.log(`Activity publish error: ${String(err)}`)
    }
  }
}

/**
 * Tells the Python side which workspaces Orca has and which voices it may give them, and downloads
 * voices a workspace was given. Until one is there, its workspace is read with the main voice.
 * Starting the plugin downloads nothing: that waits for a settings change, a voice picked for a
 * workspace, or a workspace that was not there at the start.
 */
class WorkspaceVoices {
  private sent = ''
  private queue: Promise<unknown> = Promise.resolve()
  private waiting = false
  private stopped = false
  private readonly tried = new Set<string>()
  private mayDownload = false
  private missing: unknown = null
  private atStart: Set<string> | null = null // workspace paths of the first list

  constructor(
    private readonly orca: OrcaWorkerApi,
    private readonly dir: () => string,
    private readonly state: () => SyncedState | null,
    private readonly extras: () => NonNullable<Activity['extraVoices']>,
    private readonly disabled: () => readonly string[]
  ) {}

  /** Something it depends on may have changed. Calls that come together run once. `byUser`: the
   * user changed a setting, so the voices workspaces now need may be downloaded. */
  nudge(byUser = false): void {
    if (byUser) this.mayDownload = true
    if (this.waiting || this.stopped || !this.state()?.workspace_voices) return
    this.waiting = true
    void this.serial(async () => {
      this.waiting = false
      await this.sync()
    }).catch((err) => this.orca.log(`Workspace voices error: ${String(err)}`))
  }

  set(path: string, voice: string): Promise<SpeakResult> {
    if (this.disabled().includes(voice)) {
      return Promise.resolve({ ok: false, message: 'That voice is turned off. Turn it on in Settings > Voice library first.' })
    }
    return this.serial(async () => {
      const result = await runSpeakScript(this.dir(), ['--workspace-voice'], { input: JSON.stringify({ path, voice }) })
      const answer = result.code === 0 ? (JSON.parse(result.stdout) as { ok?: unknown; missing?: unknown }) : null
      if (!answer?.ok) return { ok: false, message: 'Could not save that voice.' }
      this.tried.delete(voice) // picked again: try its download again
      this.download(answer.missing)
      return { ok: true, message: 'Voice saved.' }
    })
  }

  dispose(): void {
    this.stopped = true
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task)
    this.queue = run.catch(() => undefined)
    return run
  }

  private async sync(): Promise<void> {
    const state = this.state()
    if (this.stopped || !state?.workspace_voices) return
    const dir = this.dir()
    const list = await this.orca.host.call('workspace.list', { includeStatus: false }).catch(() => null)
    const roots = list?.workspaces.filter((w) => w.path && (!w.hostId || w.hostId === 'local')).map((w) => ({ id: w.id, path: w.path, name: w.name }))
    if (roots) {
      this.atStart ??= new Set(roots.map((w) => w.path))
      if (roots.some((w) => !this.atStart?.has(w.path))) this.mayDownload = true
    }
    // The first workspace keeps the main voice, so the one in focus comes first in a new list.
    const context = readWorkspaceVoices(dir)?.length ? null : await this.orca.host.call('workspace.readContext', {}).catch(() => null)
    const focused = roots?.find((w) => w.id === context?.workspaceId)?.path
    const recent = readHistory(dir).reverse().map((e) => e.cwd ?? '')
    const input = JSON.stringify({
      // A cut off list would look as if workspaces were gone.
      roots: list && !list.truncated ? roots : null,
      pool: autoPool(state.voice, this.extras(), (voice) => voiceDownloaded(dir, voice), this.disabled()),
      seen: [...new Set([focused ?? '', ...recent])].filter(Boolean)
    })
    if (this.stopped || dir !== this.dir()) return
    if (this.sent !== dir + input) {
      const result = await runSpeakScript(dir, ['--sync-workspaces'], { input })
      if (result.code !== 0) throw new Error('The voice list was not saved')
      this.sent = dir + input
      this.missing = (JSON.parse(result.stdout) as { missing?: unknown }).missing
    }
    if (this.mayDownload) this.download(this.missing)
  }

  /** One at a time (Python holds a lock), with progress in the panel and the status bar. */
  private download(missing: unknown): void {
    for (const voice of Array.isArray(missing) ? missing : []) {
      if (typeof voice !== 'string' || this.tried.has(voice)) continue
      this.tried.add(voice)
      void runSpeakScript(this.dir(), ['--prepare-voice', voice], { timeoutMs: 15 * 60_000 }).catch((err) =>
        this.orca.log(`Voice setup error: ${String(err)}`)
      )
    }
  }
}

const WORKSPACES_TTL_MS = 60_000
let workspaces: { at: number; list: Workspace[] } | null = null

/** Recent history, newest first, each entry labelled with the Orca workspace it came from. */
async function labelledHistory(orca: OrcaWorkerApi, voiceDir: string): Promise<HistoryEntry[]> {
  const entries = readHistory(voiceDir).slice(-12).reverse()
  if (!workspaces || Date.now() - workspaces.at > WORKSPACES_TTL_MS) {
    try {
      const result = await orca.host.call('workspace.list', { includeStatus: false })
      workspaces = {
        at: Date.now(),
        list: result.workspaces.filter((w) => w.path && w.name).map((w) => ({ path: resolve(w.path), name: w.name }))
      }
    } catch {
      workspaces = { at: Date.now(), list: [] }
    }
  }
  const list = workspaces.list
  return entries.map((entry) => {
    const cwd = entry.cwd || claudeSessionCwd(entry.sessionID ?? '')
    return { ...entry, workspace: workspaceName(cwd, list) || undefined }
  })
}

function watchAgents(orca: OrcaWorkerApi, sync: StateSync) {
  let capture = new AgentCapture()
  let running = false
  let warned = false
  let workerWarning = false
  let stopped = false
  async function poll() {
    if (running || stopped) return
    const dir = sync.dir
    const settings = sync.current
    if (!settings || (!settings.enabled && !settings.record_history)) {
      capture = new AgentCapture()
      return
    }
    running = true
    try {
      const { agents } = await localAgents<{ agents: OrcaAgent[] }>(['agent', 'list'])
      if (stopped || dir !== sync.dir) return
      const deliver = async (agent: OrcaAgent, turn: Turn) => {
        const openCode = /^opencode/i.test(agent.agent)
        if (stopped || (openCode && !sync.current?.opencode_integration)) return
        const rows = await orca.host.call('workspace.list', { includeStatus: false })
        const path = agent.worktreeId?.split('::').slice(1).join('::')
        const workspace = rows.workspaces.find(w => w.id === agent.worktreeId || (path && path === w.path))
        if (stopped || dir !== sync.dir) return
        const input = JSON.stringify({
          source: openCode ? 'opencode' : 'orca',
          orcaCapture: true,
          sessionID: agent.orcaSessionId,
          messageID: agent.orcaSessionId + ':' + agent.updatedAt,
          last_assistant_message: turn.reply,
          lastUserInput: turn.prompt,
          background: turn.dispatched,
          botTurn: turn.bot === true,
          cwd: workspace?.path || path || '',
          workspaceId: workspace?.id || agent.worktreeId,
          workspace: workspace?.name || '',
          agent: openCode ? 'opencode' : agent.agent === 'worker' ? '' : agent.agent
        })
        const result = await runSpeakScript(dir, ['--capture'], { input })
        if (result.code !== 0) throw new Error('Capture failed')
      }
      try {
        const { workers } = await localAgents<{ workers: WorkerRow[] }>(['orchestration', 'worker-list', '--full'])
        await capture.workers(workers, async run => {
          const result = await localAgents<{ tasks: TaskRow[] }>(
            ['orchestration', 'task-list', '--run', run, '--full'])
          return result.tasks
        }, deliver)
        workerWarning = false
      } catch {
        if (!workerWarning) orca.log('Orca worker reports unavailable. Continuing with agent transcripts.')
        workerWarning = true
      }
      await capture.scan(agents, id => localAgents(['agent', 'read', 'orca_session_id:' + id, '--limit', '100']), deliver)
      warned = false
    } catch {
      if (!warned) orca.log('Cannot list local Orca agents. Check that orca agent list works on this host.')
      warned = true
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => void poll(), 3000)
  timer.unref?.()
  void poll()
  return () => {
    stopped = true
    clearInterval(timer)
  }
}

let stopCapture: (() => void) | null = null

let active: StateSync | null = null
let feed: ActivityFeed | null = null
let panel: PanelVisibility | null = null
let voicesByWorkspace: WorkspaceVoices | null = null

/**
 * Forget that the panel was hidden (the worker is starting or stopping, so nothing reports it).
 * Replies still waiting for the panel are held first: they must not start talking by themselves.
 */
async function releaseHidden(dir: string): Promise<void> {
  if (!readVoiceState(dir).read_when_hidden) await runSpeakScript(dir, ['--hold-queue']).catch(() => undefined)
  await writeVoiceState(dir, { panel_hidden: false }).catch(() => {})
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const sync = new StateSync(orca)
  active = sync
  const activity = new ActivityFeed(orca, () => sync.dir)
  feed = activity
  await sync.schedule().catch(() => {})
  // Visible until the panel reports, so clear a hidden flag a previous run left behind.
  if (readVoiceState(sync.dir).panel_hidden) await releaseHidden(sync.dir)
  const visibility = new PanelVisibility((visible) => {
    void sync.run(async (dir) => {
      await writeVoiceState(dir, { panel_hidden: !visible })
      const state = sync.current
      if (!state) return
      // Hidden: the current read finishes its sentence and stops (the player checks
      // panel_hidden between sentences); replies wait in the queue and play when it shows again.
      await refreshStatusBar(orca, state, visible)
      activity.nudge()
    }).catch((err) => orca.log(`Panel visibility error: ${String(err)}`))
  })
  panel = visibility
  activity.onStatus = (status) => {
    if (sync.current) void refreshStatusBar(orca, sync.current, visibility.visible, status).catch(() => {})
  }
  activity.panelState = () => {
    const state = sync.current
    const saved = readVoiceState(sync.dir)
    const now = Date.now()
    const quiet = isQuiet(saved.quiet_until, now)
    const own = readWorkspaceVoices(sync.dir, saved)
    return {
      panelVisible: visibility.visible,
      autoReadActive: state ? autoReadActive(state, visibility.visible, quiet) : visibility.visible,
      quietUntil: quiet ? saved.quiet_until : 0, // the feed's timer notices the end, panel open or not
      ...(own ? { workspaceVoices: own } : {}) // storage takes no undefined values
    }
  }
  const workspaceVoices = new WorkspaceVoices(
    orca, () => sync.dir, () => sync.current, () => activity.extraVoices, () => readVoiceState(sync.dir).disabled_voices
  )
  voicesByWorkspace = workspaceVoices
  workspaceVoices.nudge()
  stopCapture = watchAgents(orca, sync)
  activity.start()
  void activity.discover()
  orca.settings.onDidChange(() => void sync.schedule())

  orca.events.on('workspace.changed', () => {
    workspaceVoices.nudge()
    if (!sync.current?.focused_workspace_only && !sync.current?.announce_workspace) return
    void refreshFocusedWorkspace(orca, sync.dir).catch((err) =>
      orca.log(`Focused workspace sync error: ${String(err)}`)
    )
  })

  const stop = async (reason: string) => {
    const stopped = await stopPlayback(sync.dir, reason).catch(() => false)
    return { stopped, message: stopped ? 'Stopped voice playback.' : 'No active voice playback.' }
  }
  /** Runs a read and keeps the panel's "Preparing speech…" indicator honest. */
  const tracked = async (entry: string | null, run: () => Promise<SpeakResult>): Promise<SpeakResult> => {
    activity.request(entry)
    const result = await run()
    if (!result.ok) activity.cancelRequest()
    return result
  }
  const toggleSameRead = (source: string, entry: string | null): Promise<SpeakResult> | null => {
    const playback = readVoiceStatus(sync.dir).playback
    if (playback.phase === 'idle' || playback.source !== source || (playback.entry ?? null) !== entry) return null
    return Promise.resolve(setPlaybackPaused(sync.dir, !playback.paused))
  }
  const speakSelection = async (toggleCurrent = false) => {
    // Python compares the clipboard with what is being read: the same text pauses or resumes,
    // other text starts reading.
    const args = toggleCurrent ? ['--speak-selection', '--toggle'] : ['--speak-selection']
    const result = await tracked(null, () => speak(sync.dir, args, 'Reading the selected text aloud.'))
    if (result.ok && (result.message === 'Paused.' || result.message === 'Resumed.')) activity.cancelRequest()
    return result
  }
  const speakLast = async (role: 'user' | 'assistant', workspaceOnly = false, toggleCurrent = false) => {
    if (role === 'user' || !workspaceOnly) {
      if (toggleCurrent) {
        const entry = readHistory(sync.dir).reverse().find((item) => item.role === role)
        const toggled = entry ? toggleSameRead('manual', entry.id) : null
        if (toggled) return toggled
      }
      return tracked(null, () =>
        speak(
          sync.dir,
          ['--speak-history', role],
          role === 'user' ? 'No recent prompt to read.' : 'No recent reply to read.'
        )
      )
    }

    const context = await orca.host.call('workspace.readContext', {})
    if (!context?.workspaceId) return { ok: false, message: 'Open a workspace first: this reads the latest reply of the workspace you are in.' }
    const result = await orca.host.call('workspace.list', { includeStatus: false })
    const workspaces = result.workspaces
      .filter((item) => item.path && item.name)
      .map((item) => ({ id: item.id, path: resolve(item.path), name: item.name }))
    const reply = readHistory(sync.dir).reverse().find((entry) => {
      if (entry.role !== 'assistant') return false
      const cwd = entry.cwd || claudeSessionCwd(entry.sessionID ?? '')
      return !!cwd && workspaceFor(cwd, workspaces)?.id === context.workspaceId
    })
    if (!reply) return { ok: false, message: 'No reply from an agent in this workspace yet. Replies appear here once an agent answers.' }
    if (toggleCurrent) {
      const toggled = toggleSameRead('manual', reply.id)
      if (toggled) return toggled
    }
    return tracked(reply.id, () =>
      speak(sync.dir, ['--speak-entry', reply.id], 'Could not read the latest reply in this workspace. Try again, or play it from History.')
    )
  }
  const testVoice = () =>
    tracked(null, async () => startTestVoice(sync.dir))

  orca.panels.handle('voice.prepareUninstall', async (input) => {
    if (input?.confirm !== true) return { ok: false, message: 'Confirm cleanup before uninstalling.' }
    stopCapture?.()
    return sync.prepareUninstall()
  })
  orca.panels.handle('voice.test', testVoice)
  orca.panels.handle('voice.stop', () => stop('panel Stop button'))
  orca.panels.handle('voice.status', async () => readVoiceStatus(sync.dir))
  orca.panels.handle('voice.history', async () => ({ entries: await labelledHistory(orca, sync.dir) }))
  orca.panels.handle('voice.openEntry', async (input) => {
    const id = typeof input?.id === 'string' ? input.id.trim() : ''
    const entry = id ? readHistory(sync.dir).find((item) => item.id === id) : undefined
    if (!entry || entry.role !== 'assistant') return { ok: false, message: 'That reply is no longer available.' }
    const cwd = entry.cwd || claudeSessionCwd(entry.sessionID ?? '')
    if (!cwd) return { ok: false, message: 'This reply is not linked to an Orca workspace.' }
    const result = await orca.host.call('workspace.list', { includeStatus: false })
    const workspace = workspaceFor(cwd, result.workspaces
      .filter((item) => item.path && item.name)
      .map((item) => ({ id: item.id, path: resolve(item.path), name: item.name })))
    if (!workspace?.id) return { ok: false, message: 'Could not find the workspace for this reply.' }
    const supportsWorkspaceAgentStatus = orca.api.major > 1 || (orca.api.major === 1 && orca.api.minor >= 10)
    if (entry.sessionID && supportsWorkspaceAgentStatus && orca.host.has('agents.list')) {
      const { agents } = await orca.host.call('agents.list', { workspaceId: workspace.id })
      let found = agents.some((item) => item.sessionId === entry.sessionID)
      if (!found) {
        // `agents.list` may omit managed chats or report a provider sessionId instead of `orcaSessionId`.
        try {
          const local = await localAgents<{ agents: OrcaAgent[] }>(['agent', 'list'])
          found = (local.agents ?? []).some((item) => matchesOrcaAgent(item, entry.sessionID!))
        } catch {
          // Local CLI unavailable: rely on `agents.list` alone.
        }
      }
      // `done` only means the agent finished its turn, and chat agents have no terminal: it is closed once it leaves both lists.
      if (!found) return { ok: false, message: 'That agent has finished, so there is nothing to open. Its reply stays in History.' }
    }
    await orca.host.call('workspace.open', { workspaceId: workspace.id })
    return { ok: true, message: `Opened ${workspace.name}.` }
  })
  orca.panels.handle('voice.speakEntry', async (input) => {
    const id = typeof input?.id === 'string' ? input.id.trim() : ''
    if (!id) return { ok: false, message: 'No message selected.' }
    const start = typeof input?.startSentence === 'number' && Number.isFinite(input.startSentence)
      ? Math.max(1, Math.floor(input.startSentence)) : 1
    const args = ['--speak-entry', id, ...(start > 1 ? ['--start', String(start)] : [])]
    return tracked(id, () => speak(sync.dir, args, 'Could not read that message.'))
  })
  orca.panels.handle('voice.transcript', async (input) => entryTranscript(sync.dir, input?.id))
  orca.panels.handle('voice.speakSelection', async (input) => speakSelection(input?.toggleCurrent === true))
  orca.panels.handle('voice.speakText', async (input) => {
    const text = typeof input?.text === 'string' ? input.text.trim() : ''
    if (!text) return { ok: false, message: 'Nothing to read.' }
    if (text.length > SPEAK_TEXT_LIMIT) return { ok: false, message: 'That text is too long to read.' }
    const label = typeof input?.label === 'string' ? input.label.trim().slice(0, 80) : ''
    // The text goes over stdin, never the command line, so it stays out of process lists.
    return tracked(null, () => speakText(sync.dir, text, label))
  })
  orca.panels.handle('voice.seek', async (input) => {
    const { pid, sentence } = input ?? {}
    const current = readVoiceStatus(sync.dir).playback
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(sentence) || pid !== current.pid ||
        current.phase !== 'playing' || sentence < 1 || sentence > (current.sentences ?? 0)) {
      return { ok: false, message: 'Playback changed or sentence unavailable.' }
    }
    return speak(sync.dir, ['--jump', String(pid), String(sentence)], 'Could not move to that sentence.')
  })
  orca.panels.handle('voice.previous', () => speak(sync.dir, ['--seek', '-1'], 'Previous sentence.'))
  orca.panels.handle('voice.next', () => speak(sync.dir, ['--seek', '1'], 'Next sentence.'))
  const skip = () => speak(sync.dir, ['--skip'], 'Skipped.')
  const clearQueue = () => speak(sync.dir, ['--clear-queue'], 'Queue cleared.')
  orca.panels.handle('voice.panelVisible', async (input) => {
    if (typeof input?.visible !== 'boolean') return { ok: false }
    visibility.report(input.visible)
    return { ok: true }
  })
  orca.panels.handle('voice.skip', skip)
  orca.panels.handle('voice.playQueued', async (input) => {
    const id = typeof input?.id === 'string' ? input.id : ''
    // Queue ids are short hex strings; anything else never reaches the command line.
    if (!/^\w[\w-]{0,63}$/.test(id)) return { ok: false, message: 'That reply is no longer waiting.' }
    return tracked(null, () => speak(sync.dir, ['--play-queued', id], 'Reading the selected reply aloud.'))
  })
  orca.panels.handle('voice.clearQueue', clearQueue)
  const setQuiet = async (mode: QuietMode): Promise<SpeakResult> => {
    const result = await speak(sync.dir, ['--quiet', mode], mode === 'off' ? 'Quiet mode is off.' : 'Quiet mode is on.')
    activity.nudge()
    return result
  }
  orca.panels.handle('voice.quiet', async (input) => {
    const mode = input?.mode
    if (!['30', '60', 'on', 'off'].includes(mode)) return { ok: false, message: 'Choose how long to stay quiet.' }
    return setQuiet(mode)
  })
  orca.panels.handle('voice.setWorkspaceVoice', async (input) => {
    const { path, voice } = input ?? {}
    if (typeof path !== 'string' || typeof voice !== 'string' || !voice.trim() || voice.length > 200) {
      return { ok: false, message: 'Choose a workspace and a voice.' }
    }
    return workspaceVoices.set(path, voice)
  })
  orca.panels.handle('voice.piperCatalog', async (input) => {
    if (typeof input?.query !== 'string' || input.query.length > 120) {
      return { ok: false, message: 'Type a shorter search: a voice name, a language or a country (120 characters at most).', voices: [] }
    }
    try {
      return { ok: true, voices: searchPiperCatalog(await officialPiperCatalog(), input.query) }
    } catch (error) {
      return { ok: false, message: catalogProblem(error), voices: [] }
    }
  })
  orca.panels.handle('voice.addPiperVoice', async (input) => {
    const id = typeof input?.id === 'string' ? input.id : ''
    if (!id || id.length > 120) return { ok: false, message: 'Search the Piper catalog and pick a voice to add.' }
    let voice: PiperCatalogVoice | undefined
    try {
      voice = (await officialPiperCatalog()).find((entry) => entry.id === id)
    } catch (error) {
      return { ok: false, message: catalogProblem(error) }
    }
    if (!voice) return { ok: false, message: 'That voice is no longer in the Piper catalog. Search again and pick another.' }

    const dir = sync.dir
    const saved = readVoiceState(dir)
    const piperVoices = saved.piper_voices.some((entry) => entry.id === id)
      || VOICES.some((entry) => entry.id === PIPER_PREFIX + id)
      ? saved.piper_voices
      : [...saved.piper_voices, voice]
    await writeVoiceState(dir, {
      piper_voices: piperVoices,
      disabled_voices: saved.disabled_voices.filter((disabled) => disabled !== PIPER_PREFIX + id)
    })
    activity.nudge()
    workspaceVoices.nudge()
    return { ok: true, message: 'Voice added. Its model downloads the first time you use it.' }
  })
  orca.panels.handle('voice.setVoiceEnabled', async (input) => {
    const { id, enabled } = input ?? {}
    if (typeof id !== 'string' || id.length > 200 || typeof enabled !== 'boolean') {
      return { ok: false, message: 'Could not change that voice. Reopen Settings > Voice library and try again.' }
    }
    const saved = readVoiceState(sync.dir)
    if (!activity.extraVoices.length && activity.discovering) await activity.discovering
    const extra = activity.extraVoices
    const known = [...new Set([
      ...VOICES.map((voice) => voice.id),
      ...extra.map((voice) => voice.id),
      ...saved.piper_voices.map((voice) => PIPER_PREFIX + voice.id)
    ])]
    if (!known.includes(id)) {
      return { ok: false, message: 'That voice is no longer in the voice library (it may have been removed). Reopen Settings to refresh the list.' }
    }

    const disabled = new Set(saved.disabled_voices)
    if (enabled) disabled.delete(id)
    else disabled.add(id)
    const available = known.filter((voice) => !disabled.has(voice))
    if (!available.length) return { ok: false, message: 'This is the last voice that is on. Turn another voice on first.' }

    const currentVoice = saved.voice
    let switchedTo: string | null = null
    if (!enabled && currentVoice === id) {
      const currentExtra = extra.find((voice) => voice.id === currentVoice)
      const currentEngine = engineOf(currentVoice, extra)
      const currentLanguage = currentExtra?.lang ?? voiceLang(currentVoice)
      const fallback = available.find((voice) => {
        const detail = extra.find((entry) => entry.id === voice)
        return engineOf(voice, extra) === currentEngine && (detail?.lang ?? voiceLang(voice)) === currentLanguage
      }) ?? available.find((voice) => engineOf(voice, extra) === currentEngine) ?? available[0]
      await orca.settings.set('voice', fallback)
      switchedTo = fallback
    }
    await writeVoiceState(sync.dir, { disabled_voices: [...disabled] })
    await sync.schedule()
    if (readVoiceStatus(sync.dir).playback.voice === id) {
      try {
        await stopPlayback(sync.dir, 'voice disabled')
      } catch (error) {
        activity.nudge()
        workspaceVoices.nudge()
        return { ok: false, message: `The voice is off, but the read in progress could not be stopped. Press Stop to end it. (${errorText(error)})` }
      }
    }
    activity.nudge()
    workspaceVoices.nudge()
    const name = voiceDisplayName(id)
    if (enabled) return { ok: true, message: `${name} is on again.` }
    return {
      ok: true,
      message: switchedTo
        ? `${name} is off. The main voice is now ${voiceDisplayName(switchedTo)}, and workspaces that used ${name} read with it.`
        : `${name} is off. It is hidden from voice lists, and workspaces that used it read with the main voice.`
    }
  })
  orca.panels.handle('voice.clearHistory', async () => {
    const result = await speak(sync.dir, ['--clear-history'], 'History cleared.')
    if (result.ok) await activity.refreshHistory()
    return result
  })
  orca.panels.handle('voice.pause', () => setPlaybackPaused(sync.dir, true))
  orca.panels.handle('voice.resume', () => setPlaybackPaused(sync.dir, false))
  orca.panels.handle('voice.speakLast', async (input) =>
    speakLast(input?.role === 'user' ? 'user' : 'assistant', input?.workspaceOnly === true, input?.toggleCurrent === true))

  const toggle = async () => {
    const next: VoiceState = await toggleVoiceState(sync.dir, 'enabled')
    await sync.schedule()
    return next.enabled ? `AgentVoice ON (${voiceDisplayName(next.voice)} at ${speedLabel(next.rate)})` : 'AgentVoice OFF'
  }
  orca.commands.register('agent-voice.toggle', toggle)
  orca.commands.register('agent-voice.stop', async () => (await stop('Stop command or hotkey')).message)
  orca.commands.register('agent-voice.test', async () => (await testVoice()).message)
  orca.commands.register('agent-voice.speak-selection', async () => (await speakSelection()).message)
  orca.commands.register('agent-voice.read-last-reply', async () => (await speakLast('assistant')).message)
  orca.commands.register('agent-voice.read-last-user', async () => (await speakLast('user')).message)
  // Transport hotkeys: they act on the current read only, and never start one except play-pause.
  orca.commands.register('agent-voice.play-pause', async () => {
    const playback = readVoiceStatus(sync.dir).playback
    if (playback.phase === 'loading') return 'Preparing.'
    if (playback.phase === 'playing') {
      return playback.paused
        ? setPlaybackPaused(sync.dir, false).message
        : setPlaybackPaused(sync.dir, true).message
    }
    return (await speakLast('assistant')).message
  })
  const step = async (delta: '-1' | '1', done: string) =>
    readVoiceStatus(sync.dir).playback.phase === 'playing'
      ? (await speak(sync.dir, ['--seek', delta], done)).message
      : 'Nothing is playing.'
  orca.commands.register('agent-voice.previous', () => step('-1', 'Previous sentence.'))
  orca.commands.register('agent-voice.next', () => step('1', 'Next sentence.'))
  // The status bar item's click: what it does follows what the item shows.
  orca.commands.register('agent-voice.status-action', async () => {
    const status = readVoiceStatus(sync.dir)
    const { playback, setup } = status
    if (setup.phase === 'installing' || setup.phase === 'downloading' || (setup.phase === 'error' && playback.phase === 'idle')) {
      if (!visibility.visible) {
        // No API opens a plugin panel; opening the right sidebar is the closest.
        await orca.host.call('commands.run', { action: 'sidebar.right.toggle' }).catch(() => undefined)
      }
      return setup.phase === 'error' ? setup.message || 'Voice setup failed.' : 'Setting up voice.'
    }
    if (playback.phase === 'loading') return 'Preparing.'
    if (playback.phase === 'playing') {
      return playback.paused
        ? setPlaybackPaused(sync.dir, false).message
        : setPlaybackPaused(sync.dir, true).message
    }
    if (isQuiet(readVoiceState(sync.dir).quiet_until, Date.now())) return (await setQuiet('off')).message
    return toggle()
  })
  orca.commands.register('agent-voice.quiet-30', async () => (await setQuiet('30')).message)
  orca.commands.register('agent-voice.quiet-off', async () => (await setQuiet('off')).message)
  orca.commands.register('agent-voice.skip', async () => (await skip()).message)
  orca.commands.register('agent-voice.clear-queue', async () => (await clearQueue()).message)
}

export function deactivate(): void {
  // Nothing reports visibility once the worker is gone: never leave automatic reading paused.
  const dir = active?.dir
  if (panel && !panel.visible && dir) void releaseHidden(dir)
  if (active?.current?.keep_neutts_warm && dir) void stopNeuttsHelper(dir)
  stopCapture?.()
  stopCapture = null
  active?.dispose()
  active = null
  feed?.dispose()
  feed = null
  voicesByWorkspace?.dispose()
  voicesByWorkspace = null
  barShown.clear()
  panel?.dispose()
  panel = null
  workspaces = null
}
