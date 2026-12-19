import { spawn } from 'node:child_process'
import { existsSync, statSync, watch, type FSWatcher } from 'node:fs'
import { join, resolve } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { ACTIVITY_KEY, HISTORY_KEY, type Activity, type HistoryEntry, type SpeakResult, type VoiceStatus } from './protocol'
import { PIPER_PREFIX, RATES, VOICES, isLocal } from './voices'
import {
  AgentCapture,
  localAgents,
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
  type Workspace,
  workspaceName,
  runSpeakScript,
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

/** The name the panel shows: "HFC", "Andrew". Unknown ids fall back to the speaker part. */
export function voiceDisplayName(voice: string): string {
  if (voice.startsWith('system:')) return voice.slice(7)
  if (voice.startsWith('kokoro:')) return voice.slice(10).replace(/^./, c => c.toUpperCase())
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
export function autoReadActive(state: SyncedState, panelVisible: boolean): boolean {
  return state.enabled && (panelVisible || state.read_when_hidden)
}

export const HIDDEN_TOOLTIP =
  'Auto-read pauses while the AgentVoice panel is hidden (Settings: Keep reading when the sidebar is collapsed)'

type BarIcon = 'bot' | 'pause' | 'play' | 'stop' | 'download' | 'warning'
type BarTone = 'neutral' | 'accent' | 'warning'
export type BarItem = { id: string; text: string; icon: BarIcon; tone: BarTone; tooltip: string; visible?: boolean }

const MOD = process.platform === 'darwin' ? 'Cmd' : 'Ctrl'
export const HOTKEYS_HINT = `${MOD}+Alt+K play/pause, ${MOD}+Alt+Shift+K stop, ${MOD}+Alt+V auto-read on/off.`

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}\u2026` : clean
}

/**
 * The single status bar item (plus a stop button shown only while reading), from the state in
 * effect. Orca fixes an item's command in the manifest, so its command
 * (agent-voice.status-action) acts by state: pause, resume, open the panel, or toggle auto-read.
 */
export function statusBarView(state: SyncedState, panelVisible: boolean, status: VoiceStatus): { main: BarItem; stop: BarItem } {
  const on = autoReadActive(state, panelVisible)
  const playback = status.playback
  const setup = status.setup
  const queued = playback.queued ?? playback.queue?.length ?? 0
  const more = queued > 0 ? ` +${queued}` : ''
  const queueLine = queued > 0 ? ` ${queued} repl${queued === 1 ? 'y' : 'ies'} queued.` : ''
  const voice = `${voiceDisplayName(state.voice)} at ${speedLabel(state.rate)}`
  const autoLine = on
    ? `Auto-read on (${voice}).`
    : state.enabled
      ? `${HIDDEN_TOOLTIP}.`
      : 'Auto-read off.'
  const what = playback.label || playback.workspace || ''
  const reading = playback.phase !== 'idle'
  let main: BarItem
  if (setup.phase === 'installing' || setup.phase === 'downloading') {
    const pct = setup.phase === 'downloading' && typeof setup.progress === 'number' ? ` ${Math.round(setup.progress * 100)}%` : ''
    main = { id: 'agent-voice-toggle', text: `Setting up voice${pct}`, icon: 'download', tone: 'warning',
      tooltip: `AgentVoice: setting up ${voiceDisplayName(setup.voice || state.voice)}. Click to open the panel. ${autoLine} ${HOTKEYS_HINT}` }
  } else if (setup.phase === 'error' && !reading) {
    main = { id: 'agent-voice-toggle', text: clip(setup.message || 'Voice setup failed', 24), icon: 'warning', tone: 'warning',
      tooltip: `AgentVoice: ${setup.message || 'voice setup failed'}. Click to open the panel. ${autoLine} ${HOTKEYS_HINT}` }
  } else if (playback.phase === 'loading') {
    main = { id: 'agent-voice-toggle', text: `${clip(what || 'Preparing', 16)}${more}`, icon: 'pause', tone: 'accent',
      tooltip: `AgentVoice: preparing ${what ? `a reply from ${what}` : 'speech'}.${queueLine} ${autoLine} ${HOTKEYS_HINT}` }
  } else if (playback.phase === 'playing' && playback.paused) {
    main = { id: 'agent-voice-toggle', text: `Paused${more}`, icon: 'play', tone: 'neutral',
      tooltip: `AgentVoice: paused${what ? ` (${what})` : ''}. Click to resume.${queueLine} ${autoLine} ${HOTKEYS_HINT}` }
  } else if (playback.phase === 'playing') {
    main = { id: 'agent-voice-toggle', text: `${clip(what || 'Reading', 16)}${more}`, icon: 'pause', tone: 'accent',
      tooltip: `AgentVoice: reading${what ? ` from ${what}` : ''}${playback.preview ? `: "${clip(playback.preview, 60)}"` : ''}. Click to pause.${queueLine} ${autoLine} ${HOTKEYS_HINT}` }
  } else if (on) {
    main = { id: 'agent-voice-toggle', text: '', icon: 'bot', tone: 'neutral',
      tooltip: `AgentVoice: ${autoLine} Click to turn auto-read off.${queueLine} ${HOTKEYS_HINT}` }
  } else {
    main = { id: 'agent-voice-toggle', text: 'Off', icon: 'bot', tone: 'neutral',
      tooltip: `AgentVoice: ${autoLine} ${state.enabled ? 'Click to turn auto-read off.' : 'Click to turn auto-read on.'} ${HOTKEYS_HINT}` }
  }
  const stop: BarItem = { id: 'agent-voice-stop', text: '', icon: 'stop', tone: 'neutral', visible: reading,
    tooltip: `Stop reading and clear the queue (${MOD}+Alt+Shift+K)` }
  return { main, stop }
}

const barShown = new Map<string, string>()

/** Updates the status bar items when what they show changed. */
async function refreshStatusBar(orca: OrcaWorkerApi, state: SyncedState, panelVisible = panel?.visible ?? true,
  status: VoiceStatus | null = null): Promise<void> {
  const view = statusBarView(state, panelVisible, status ?? readVoiceStatus(active?.dir ?? defaultVoiceDir()))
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
      const disabled = { enabled: false, opencode_integration: false }
      try {
        await writeVoiceState(dir, disabled)
        const state = readVoiceState(dir)
        if (state.enabled || state.opencode_integration) throw new Error('Settings did not persist')
      } catch {
        failures.push('Could not disable readback and OpenCode in the voice folder.')
      }
      for (const key of ['enabled', 'opencodeIntegration']) {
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
    if ((isLocal(next.voice) || next.voice.startsWith('kokoro:')) && next.voice !== previous?.voice) {
      // Install the runtime and download the voice now, so the first read does not wait for it.
      feed?.pickVoice(next.voice)
      void runSpeakScript(this.voiceDir, ['--prepare'], { timeoutMs: 15 * 60_000 }).catch((err) =>
        this.orca.log(`Voice setup error: ${String(err)}`)
      )
    }
    await refreshStatusBar(this.orca, next)
    feed?.nudge()
    if (next.opencode_integration) {
      try {
        syncOpenCodeIntegration(this.voiceDir, true)
      } catch (err) {
        this.orca.log(`OpenCode integration sync error: ${String(err)}`)
      }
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
const WATCHED = new Set(['.voice-status.json', '.voice-setup.json', '.voice-history.json', '.voice-queue.json'])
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
  private extraVoices: Activity['extraVoices'] = []

  private listener: { dispose(): void } | null = null
  private watcher: FSWatcher | null = null
  private watchedDir = ''
  private soon: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly orca: OrcaWorkerApi,
    private readonly dir: () => string
  ) {}

  async discover(): Promise<void> {
    const dir = this.dir()
    try {
      const result = await runSpeakScript(dir, ['--voices'], { timeoutMs: 20000 })
      if (dir !== this.dir() || !this.timer) return
      const voices = JSON.parse(result.stdout)
      if (Array.isArray(voices)) this.extraVoices = voices
      await this.tick()
    } catch (err) {
      this.orca.log(`Voice discovery failed: ${String(err)}`)
    }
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
  panelState: () => { panelVisible: boolean; autoReadActive: boolean } = () => ({ panelVisible: true, autoReadActive: true })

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
    const activity: Activity = {
      ...status,
      requested: this.requested ? { entry: this.requested.entry } : null,
      preparingVoice: this.picked?.voice ?? null,
      extraVoices: this.extraVoices,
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
    return { panelVisible: visibility.visible, autoReadActive: state ? autoReadActive(state, visibility.visible) : visibility.visible }
  }
  stopCapture = watchAgents(orca, sync)
  activity.start()
  void activity.discover()
  orca.settings.onDidChange(() => void sync.schedule())

  orca.events.on('workspace.changed', () => {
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
  const speakSelection = () =>
    tracked(null, () => speak(sync.dir, ['--speak-selection'], 'No selected text found on the clipboard.'))
  const speakLast = (role: 'user' | 'assistant') =>
    tracked(null, () =>
      speak(
        sync.dir,
        ['--speak-history', role],
        role === 'user' ? 'No recent prompt to read.' : 'No recent reply to read.'
      )
    )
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
  orca.panels.handle('voice.speakEntry', async (input) => {
    const id = typeof input?.id === 'string' ? input.id.trim() : ''
    if (!id) return { ok: false, message: 'No message selected.' }
    const start = typeof input?.startSentence === 'number' && Number.isFinite(input.startSentence)
      ? Math.max(1, Math.floor(input.startSentence)) : 1
    const args = ['--speak-entry', id, ...(start > 1 ? ['--start', String(start)] : [])]
    return tracked(id, () => speak(sync.dir, args, 'Could not read that message.'))
  })
  orca.panels.handle('voice.transcript', async (input) => entryTranscript(sync.dir, input?.id))
  orca.panels.handle('voice.speakSelection', speakSelection)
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
  orca.panels.handle('voice.clearHistory', async () => {
    const result = await speak(sync.dir, ['--clear-history'], 'History cleared.')
    if (result.ok) await activity.refreshHistory()
    return result
  })
  orca.panels.handle('voice.pause', () => speak(sync.dir, ['--pause'], 'Paused.'))
  orca.panels.handle('voice.resume', () => speak(sync.dir, ['--resume'], 'Resumed.'))
  orca.panels.handle('voice.speakLast', async (input) => speakLast(input?.role === 'user' ? 'user' : 'assistant'))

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
        ? (await speak(sync.dir, ['--resume'], 'Resumed.')).message
        : (await speak(sync.dir, ['--pause'], 'Paused.')).message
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
        ? (await speak(sync.dir, ['--resume'], 'Resumed.')).message
        : (await speak(sync.dir, ['--pause'], 'Paused.')).message
    }
    return toggle()
  })
  orca.commands.register('agent-voice.skip', async () => (await skip()).message)
  orca.commands.register('agent-voice.clear-queue', async () => (await clearQueue()).message)
}

export function deactivate(): void {
  // Nothing reports visibility once the worker is gone: never leave automatic reading paused.
  const dir = active?.dir
  if (panel && !panel.visible && dir) void releaseHidden(dir)
  stopCapture?.()
  stopCapture = null
  active?.dispose()
  active = null
  feed?.dispose()
  feed = null
  barShown.clear()
  panel?.dispose()
  panel = null
  workspaces = null
}
