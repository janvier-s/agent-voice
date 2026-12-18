import { spawn } from 'node:child_process'
import { existsSync, watch, type FSWatcher } from 'node:fs'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { SpeakResult } from './protocol'
import {
  BUNDLED_VOICE_DIR,
  SETTING_KEYS,
  defaultVoiceDir,
  SYNCED_KEYS,
  focusedWorkspacePath,
  pickSynced,
  pythonFor,
  readHistory,
  readVoiceState,
  runSpeakScript,
  statePath,
  stopPlayback,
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

function shortVoiceLabel(voice: string): string {
  return (voice.split('-').pop() ?? voice).replace(/Neural$/i, '')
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

async function refreshStatusBar(orca: OrcaWorkerApi, state: SyncedState): Promise<void> {
  await orca.host.call('statusBar.update', {
    id: 'agent-voice-toggle',
    text: state.enabled ? `Voice: ${shortVoiceLabel(state.voice)}` : 'Voice: OFF',
    icon: state.enabled ? 'play' : 'pause',
    tone: state.enabled ? 'success' : 'neutral',
    tooltip: state.enabled
      ? `AgentVoice ON (${state.voice} @ ${state.rate}) — click or ${TOGGLE_HOTKEY} to mute`
      : `AgentVoice OFF — click or ${TOGGLE_HOTKEY} to enable`
  })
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
  return { ok: true, message: `Playing test line with ${shortVoiceLabel(state.voice)} at ${state.rate}.` }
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
    if (!next.enabled && (previous?.enabled ?? true)) await stopPlayback(this.voiceDir).catch(() => false)
    await refreshStatusBar(this.orca, next)
    if (next.opencode_integration) {
      try {
        syncOpenCodeIntegration(this.voiceDir, true)
      } catch (err) {
        this.orca.log(`OpenCode integration sync error: ${String(err)}`)
      }
    }
    if (next.focused_workspace_only && !previous?.focused_workspace_only) {
      await refreshFocusedWorkspace(this.orca, this.voiceDir).catch((err) =>
        this.orca.log(`Focused workspace sync error: ${String(err)}`)
      )
    }
  }
}

let active: StateSync | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const sync = new StateSync(orca)
  active = sync
  await sync.schedule().catch(() => {})
  orca.settings.onDidChange(() => void sync.schedule())

  orca.events.on('workspace.changed', () => {
    if (!sync.current?.focused_workspace_only) return
    void refreshFocusedWorkspace(orca, sync.dir).catch((err) =>
      orca.log(`Focused workspace sync error: ${String(err)}`)
    )
  })

  const stop = async () => {
    const stopped = await stopPlayback(sync.dir).catch(() => false)
    return { stopped, message: stopped ? 'Stopped voice playback.' : 'No active voice playback.' }
  }
  const speakSelection = () => speak(sync.dir, ['--speak-selection'], 'No selected text found on the clipboard.')
  const speakLast = (role: 'user' | 'assistant') =>
    speak(
      sync.dir,
      ['--speak-history', role],
      role === 'user' ? 'No recent prompt to read.' : 'No recent reply to read.'
    )

  orca.panels.handle('voice.test', async () => startTestVoice(sync.dir))
  orca.panels.handle('voice.stop', stop)
  orca.panels.handle('voice.history', async () => ({ entries: readHistory(sync.dir).slice(-12).reverse() }))
  orca.panels.handle('voice.speakEntry', async (input) => {
    const id = typeof input?.id === 'string' ? input.id.trim() : ''
    if (!id) return { ok: false, message: 'No message selected.' }
    return speak(sync.dir, ['--speak-entry', id], 'Could not read that message.')
  })
  orca.panels.handle('voice.speakSelection', speakSelection)
  orca.panels.handle('voice.speakLast', async (input) => speakLast(input?.role === 'user' ? 'user' : 'assistant'))

  orca.commands.register('agent-voice.toggle', async () => {
    const next: VoiceState = await toggleVoiceState(sync.dir, 'enabled')
    await sync.schedule()
    return next.enabled ? `AgentVoice ON (${next.voice} @ ${next.rate})` : 'AgentVoice OFF'
  })
  orca.commands.register('agent-voice.stop', async () => (await stop()).message)
  orca.commands.register('agent-voice.test', async () => startTestVoice(sync.dir).message)
  orca.commands.register('agent-voice.speak-selection', async () => (await speakSelection()).message)
  orca.commands.register('agent-voice.read-last-reply', async () => (await speakLast('assistant')).message)
  orca.commands.register('agent-voice.read-last-user', async () => (await speakLast('user')).message)
}

export function deactivate(): void {
  active?.dispose()
  active = null
}
