import {
  atom,
  Badge,
  Box,
  Button,
  Heading,
  List,
  ListItem,
  IconButton,
  Progress,
  RadioGroup,
  RelativeTime,
  Row,
  Select,
  Slider,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  Toolbar,
  plugin,
  read,
  set,
  settings,
  type OrcaNode,
  type PanelContext
} from 'orca'
import {
  DEFAULT_VOICE,
  RATES,
  RATE_VALUES,
  VOICES,
  isLocal,
  languageForVoice,
  languageOptionLabel,
  languagesWithVoices,
  voiceOptions,
  DIVIDER,
  voicesForLanguage
} from './voices'
import { pickVerse, verseSpeech, type Verse } from './verses'
import { ACTIVITY_KEY, HISTORY_KEY, type Activity, type HistoryEntry, type PlaybackStatus, type SetupStatus } from './protocol'

type Config = {
  enabled: boolean
  recordHistory: boolean
  voice: string
  rate: string
  volume: number
  muteBackground: boolean
  opencodeIntegration: boolean
  focusedWorkspaceOnly: boolean
  readLinksAndIds: boolean
}

const DEFAULTS: Config = {
  enabled: true,
  recordHistory: true,
  voice: DEFAULT_VOICE,
  rate: '-5%',
  volume: 100,
  muteBackground: true,
  opencodeIntegration: true,
  focusedWorkspaceOnly: true,
  readLinksAndIds: false
}

type PanelState = Config & {
  /** Language list last picked in this panel; a multilingual voice appears in two lists. */
  language: string | null
  busy: 'test' | 'stop' | null
  notice: string | null
  error: string | null
}

const panelState = atom<PanelState>({
  ...DEFAULTS,
  language: null,
  busy: null,
  notice: null,
  error: null
})

type HistoryState = { entries: HistoryEntry[] }

/** Live progress, published by the worker to plugin storage and kept current here. */
const activityState = atom<Activity>(
  ACTIVITY_KEY,
  { playback: { phase: 'idle' }, setup: { phase: 'idle' }, requested: null, preparingVoice: null, platform: '' },
  { persist: 'storage' }
)

/** Shows "Preparing speech…" at once, before the worker's first update arrives. */
function markReadRequested(entry: string | null = null): void {
  set(panelState, { ...read(panelState), notice: null, error: null })
  set(activityState, { ...read(activityState), requested: { entry } })
}

function voiceName(voiceId: string | undefined): string {
  const extra = read(activityState).extraVoices?.find(v => v.id === voiceId)
  if (extra) return extra.label
  return VOICES.find((v) => v.id === voiceId)?.label ?? (voiceId ?? '').replace(/^piper:/, '')
}

/** Recent prompts and replies, published by the worker whenever the history file changes. */
const historyState = atom<HistoryState>(HISTORY_KEY, { entries: [] }, { persist: 'storage' })

function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value : fallback
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function applySettings(values: Record<string, unknown>): void {
  const current = read(panelState)
  const voice = asString(values.voice, current.voice)
  set(panelState, {
    ...current,
    enabled: asBoolean(values.enabled, current.enabled),
    recordHistory: asBoolean(values.recordHistory, current.recordHistory),
    voice,
    rate: typeof values.rate === 'string' && RATE_VALUES.includes(values.rate) ? values.rate : DEFAULTS.rate,
    volume: Math.max(0, Math.min(100, Math.round(asNumber(values.volume, current.volume)))),
    muteBackground: asBoolean(values.muteBackground, current.muteBackground),
    opencodeIntegration: asBoolean(values.opencodeIntegration, current.opencodeIntegration),
    focusedWorkspaceOnly: asBoolean(values.focusedWorkspaceOnly, current.focusedWorkspaceOnly),
    readLinksAndIds: asBoolean(values.readLinksAndIds, current.readLinksAndIds)
  })
}

async function reloadFromSettings(): Promise<void> {
  try {
    const values = (await settings.get()) as Record<string, unknown>
    applySettings(values)
  } catch (err) {
    set(panelState, { ...read(panelState), error: `Could not load settings: ${String(err)}` })
  }
}

function previewText(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length > 180 ? `${compact.slice(0, 177)}…` : compact
}
type Answer = { ok?: boolean; message?: string }

function readFailed(error: string): void {
  const activity = read(activityState)
  if (activity.requested) set(activityState, { ...activity, requested: null })
  set(panelState, { ...read(panelState), notice: null, error })
}

async function speakRequest(run: () => Promise<Answer>, entry: string | null = null): Promise<void> {
  markReadRequested(entry)
  try {
    const answer = await run()
    if (answer?.ok === false) readFailed(answer.message || 'Could not read the text.')
  } catch (err) {
    readFailed(`Could not read the text: ${String(err)}`)
  }
}

function speakEntry(id: string): Promise<void> {
  return speakRequest(() => plugin.request('voice.speakEntry', { id }), id)
}

function speakSelection(): Promise<void> {
  return speakRequest(() => plugin.request('voice.speakSelection'))
}

let lastVerse: string | undefined

/** Easter egg: the cross button reads a random verse. */
function speakVerse(): Promise<void> {
  const verse: Verse = pickVerse(Math.random, lastVerse)
  lastVerse = verse.ref
  return speakRequest(() => plugin.request('voice.speakText', { text: verseSpeech(verse), label: verse.ref }))
}

function speakLast(role: 'user' | 'assistant'): Promise<void> {
  return speakRequest(() => plugin.request('voice.speakLast', { role }))
}

async function savePatch(patch: Partial<Config>, notice?: string): Promise<void> {
  const current = read(panelState)
  set(panelState, { ...current, ...patch, notice: notice ?? null, error: null })
  try {
    const entries = Object.entries(patch)
    for (const [key, value] of entries) {
      await settings.set(key, value as string | number | boolean)
    }
  } catch (err) {
    await reloadFromSettings()
    set(panelState, { ...read(panelState), notice: null, error: `Could not save setting: ${String(err)}` })
  }
}

async function testVoice(): Promise<void> {
  const current = read(panelState)
  set(panelState, { ...current, busy: 'test', notice: null, error: null })
  markReadRequested()
  try {
    const answer = await plugin.request('voice.test')
    set(panelState, {
      ...read(panelState),
      busy: null,
      notice: answer.ok ? answer.message : null,
      error: answer.ok ? null : answer.message
    })
  } catch (err) {
    set(panelState, { ...read(panelState), busy: null, error: `Test failed: ${String(err)}` })
  }
}

async function stopVoice(): Promise<void> {
  const current = read(panelState)
  set(panelState, { ...current, busy: 'stop', error: null })
  try {
    await plugin.request('voice.stop')
    set(panelState, {
      ...read(panelState),
      busy: null,
      notice: null,
      error: null
    })
  } catch (err) {
    set(panelState, { ...read(panelState), busy: null, error: `Stop failed: ${String(err)}` })
  }
}

function pickVoice(voice: string, notice?: string): void {
  if (isLocal(voice) || voice.startsWith('kokoro:')) set(activityState, { ...read(activityState), preparingVoice: voice })
  // A newly picked Edge voice shows its notice again, even if it was closed before.
  if (read(viewState).edgeNoticeClosedFor) updateView({ edgeNoticeClosedFor: null })
  void savePatch({ voice }, notice)
}

/** Install and download progress for local voices, shown under the voice picker. */
function SetupView({ setup, voice, preparing }: { setup: SetupStatus; voice: string; preparing: string | null }) {
  const kokoro = (setup.voice ?? voice).startsWith('kokoro:')
  const name = kokoro ? 'Kokoro' : voiceName(setup.voice ?? voice)
  if (setup.phase === 'installing') {
    return <Spinner label={kokoro ? "Installing Kokoro…" : "Installing Piper…"} />
  }
  if (setup.phase === 'downloading') {
    const percent = Math.round((setup.progress ?? 0) * 100)
    return <Progress label={`Downloading ${name}… ${percent}%`} value={percent} />
  }
  if (setup.phase === 'error' && setup.voice === voice) {
    return (
      <Text size="xs" tone="danger">
        {setup.message ?? `Could not set up ${name}.`}
      </Text>
    )
  }
  if (preparing && preparing === voice) return <Spinner label={`Preparing ${voiceName(voice)}…`} />
  return null
}

/** What is being read right now: preparing (spinner) or speaking (progress), with Stop. */
function PlaybackView({ activity, busy }: { activity: Activity; busy: boolean }) {
  const playback: PlaybackStatus = activity.playback
  let status = null
  if (playback.phase === 'playing') {
    const total = playback.sentences ?? null
    const at = playback.sentence ?? 1
    const where = total ? `sentence ${at} of ${playback.estimated ? 'about ' : ''}${total}` : `sentence ${at}`
    const label = playback.paused ? `Paused at ${where}` : `Speaking ${where}`
    status = <Progress label={label} value={total ? Math.round(((at - 1) / total) * 100) : undefined} />
  } else if (playback.phase === 'loading' || activity.requested !== null) {
    const waitingForSetup = activity.setup.phase === 'installing' || activity.setup.phase === 'downloading'
    status = <Spinner label={waitingForSetup ? 'Waiting for voice setup…' : 'Preparing speech…'} />
  }
  if (!status) return null
  const playing = playback.phase === 'playing'
  return (
    <Stack gap="xs">
      {status}
        <Row gap="sm" justify="center" align="center">
          {playing ? <Button size="sm" tooltip="Previous sentence" variant="outline" onPress={() => void playbackRequest('voice.previous')}>Prev</Button> : null}
          {playing ? <IconButton icon="next" label="Next sentence" variant="outline" disabled={!playback.estimated && playback.sentence === playback.sentences && !!playback.sentences} onPress={() => void playbackRequest('voice.next')} /> : null}
          <IconButton icon="stop" label="Stop" variant="outline" onPress={() => void stopVoice()} disabled={busy} />
        </Row>
    </Stack>
  )
}

const page = atom<string>('Player')

function navigate(next: string) {
  if (read(cleanup).phase === 'confirm') set(cleanup, { phase: 'idle' })
  set(page, next)
}

function Transcript({ playback }: { playback: PlaybackStatus }) {
  const { lines, pid, wordIndex } = playback
  if (!lines?.length || !pid) return playback.preview ? <Text>{playback.preview}</Text> : null
  const at = (playback.sentence ?? 1) - 1
  return (
    <Stack gap="sm">
      <SectionTitle>{playback.label ?? (playback.paused ? 'Paused' : 'Now reading')}</SectionTitle>
      <List label="Transcript">
        {lines.map((line, index) => {
          const current = index === at
          const words = line.trim().split(/\s+/)
          // Real word timing only; engines without it get the sentence cue alone.
          const highlight = current && wordIndex !== undefined && wordIndex >= 0 && wordIndex < words.length
          return (
            <ListItem key={index} current={current} onPress={() => void seekSentence(pid, index + 1)}>
              {highlight ? (
                <Row wrap gap="xs" align="center">
                  {words.map((word, i) => <Text key={i} size="sm" tone={i === wordIndex ? 'accent' : 'neutral'}>{word}</Text>)}
                </Row>
              ) : (
                <Text size="sm" muted={!current}>{line}</Text>
              )}
            </ListItem>
          )
        })}
      </List>
    </Stack>
  )
}

type Who = 'all' | 'assistant' | 'user'
type ViewState = {
  favourites?: string[]
  voiceOpen: boolean
  optionsOpen: boolean
  who: Who
  workspace: string
  /** Show Microsoft Edge (online) voices; off by default, Piper only. */
  edgeVoices?: boolean
  /** Emoji flags in the language list. */
  flags?: boolean
  /** Edge voice whose notice was closed; picking another Edge voice shows it again. */
  edgeNoticeClosedFor?: string | null
}

/** Which sections are open and how the history is filtered, kept across panel reloads. */
const VIEW_DEFAULTS: ViewState = { voiceOpen: true, optionsOpen: false, who: 'all', workspace: 'all', edgeVoices: false }

const viewState = atom<ViewState>('view', VIEW_DEFAULTS, {
  persist: 'plugin',
  // Version 2: Edge voices became opt-in, so earlier panels start with them off.
  version: 2,
  migrate: (stored) => ({ ...VIEW_DEFAULTS, ...(stored as Partial<ViewState>), edgeVoices: false })
})

function updateView(patch: Partial<ViewState>): void {
  set(viewState, { ...read(viewState), ...patch })
}

async function seekSentence(pid: number, sentence: number): Promise<void> {
  try {
    const answer = await plugin.request('voice.seek', { pid, sentence })
    set(panelState, { ...read(panelState), notice: null, error: answer.ok ? null : answer.message })
  } catch (err) {
    set(panelState, { ...read(panelState), error: `Could not jump to sentence: ${String(err)}` })
  }
}

async function playbackRequest(name: 'voice.pause' | 'voice.resume' | 'voice.previous' | 'voice.next' | 'voice.clearHistory'): Promise<void> {
  try {
    const answer = await plugin.request(name)
    set(panelState, { ...read(panelState), notice: null, error: answer.ok ? null : answer.message })
  } catch (err) {
    set(panelState, { ...read(panelState), error: `${name.slice(6)} failed: ${String(err)}` })
  }
}

/** Read, or Pause/Resume for the entry being read, or a spinner while it starts. */
function EntryButton({ entry, activity }: { entry: HistoryEntry; activity: Activity }) {
  const playback = activity.playback
  if (activity.requested?.entry === entry.id && playback.entry !== entry.id) {
    return <Spinner label="Preparing" labelHidden />
  }
  if (playback.entry === entry.id && playback.phase === 'loading') return <Spinner label="Preparing" labelHidden />
  if (playback.entry === entry.id && playback.phase === 'playing') {
    return playback.paused ? (
      <IconButton icon="play" label="Resume message" variant="outline" onPress={() => void playbackRequest('voice.resume')} />
    ) : (
      <IconButton icon="pause" label="Pause message" variant="outline" onPress={() => void playbackRequest('voice.pause')} />
    )
  }
  return <IconButton icon="play" label="Read message" variant="outline" onPress={() => void speakEntry(entry.id)} />
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(settings.onDidChange(() => void reloadFromSettings()))
  void reloadFromSettings()
}

const PANEL_RATES = new Set(['-25%', '+0%', '+32%', '+50%', '+64%', '+100%'])

type Cleanup = { phase: 'idle' | 'confirm' | 'running' | 'done' | 'error'; message?: string }
const drawer = atom<'speed' | 'volume' | 'voice' | null>(null)
const cleanup = atom<Cleanup>({ phase: 'idle' })

async function prepareUninstall(): Promise<void> {
  if (read(cleanup).phase !== 'confirm') return
  set(cleanup, { phase: 'running' })
  try {
    const result = await plugin.request('voice.prepareUninstall', { confirm: true })
    set(cleanup, { phase: result.ok ? 'done' : 'error', message: result.message })
  } catch (error) {
    set(cleanup, { phase: 'error', message: String(error) })
  }
}

function CleanupAction() {
  const state = read(cleanup)
  if (state.phase === 'running') return <Spinner label="Preparing to uninstall…" />
  if (state.phase === 'confirm') return (
    <Stack gap="xs">
      <Text size="xs" tone="warning">
        Stop playback, turn off automatic readback and remove this installation’s OpenCode integration?
        Orca removes downloads and history from its default folder when you uninstall.
      </Text>
      <Row gap="xs" wrap>
        <Button size="sm" variant="outline" onPress={() => set(cleanup, { phase: 'idle' })}>Cancel</Button>
        <Button size="sm" onPress={() => void prepareUninstall()}>Clean up</Button>
      </Row>
    </Stack>
  )
  return (
    <Stack gap="xs">
      {state.message ? <Text size="xs" tone={state.phase === 'done' ? 'success' : 'warning'}>{state.message}</Text> : null}
      {state.phase === 'done' ? (
        <Text size="xs">Remove AgentVoice in Orca’s plugin settings. Custom voice folders stay in place.</Text>
      ) : null}
      <Button size="sm" variant="outline" onPress={() => set(cleanup, { phase: 'confirm' })}>
        Clean up before uninstall
      </Button>
    </Stack>
  )
}

export default function Panel() {
  const s = read(panelState)
  const history = read(historyState)
  const activity = read(activityState)
  const view = read(viewState)
  const open = read(drawer)
  const screen = read(page)
  const last = history.entries.find(entry => entry.role === 'assistant')
  const extras = activity.extraVoices ?? []
  const engineOf = (id: string) => extras.find(v => v.id === id)?.engine ??
    (id.startsWith('kokoro:') ? 'kokoro' : id.startsWith('system:') ? 'system' : isLocal(id) ? 'piper' : 'edge')
  const engine = engineOf(s.voice)
  const edge = engine === 'edge'
  const extra = engine === 'kokoro' || engine === 'system'
  const engines = [
    { value: 'piper', label: 'Piper' },
    { value: 'kokoro', label: 'Kokoro' },
    { value: 'system', label: 'System voices' },
    { value: 'edge', label: 'Microsoft Edge (online)' }
  ].filter(e => e.value === engine || ['edge', 'piper'].includes(e.value) || extras.some(v => v.engine === e.value))
  const displayName = (id: string) => extras.find(v => v.id === id)?.label ??
    (engineOf(id) === 'edge' ? voiceName(id) + ' • Edge' : voiceName(id))
  const favourites = view.favourites ?? []
  const saved = favourites.includes(s.voice)
  const quick = favourites.filter(v => edge || engineOf(v) !== 'edge')
  const available = extras.filter(v => v.engine === engine)
  const lang = available.find(v => v.id === s.voice)?.lang ?? languageForVoice(s.voice, s.language)
  const codes = extra ? [...new Set(available.map(v => v.lang))] :
    languagesWithVoices(edge).map(l => l.code).filter(code => !edge || voicesForLanguage(code).some(v => !isLocal(v.id)))
  const languageOptions = codes.map(code => ({ value: code, label: languageOptionLabel(code, view.flags === true) }))
  const choices = (code: string) => extra
    ? available.filter(v => v.lang === code).map(v => ({ value: v.id, label: v.label }))
    : voiceOptions(code, edge, edge)
  const listed = choices(lang)
  const voiceChoices = listed.length ? listed : [{ value: s.voice, label: displayName(s.voice) }]
  function changeEngine(next: string) {
    const pool = next === 'piper' || next === 'edge'
      ? VOICES.filter(v => engineOf(v.id) === next) : extras.filter(v => v.engine === next)
    const matching = pool.filter(v => v.lang === lang)
    const fallback = next === 'piper' ? DEFAULT_VOICE : pool[0]?.id
    const id = matching.find(v => v.id === DEFAULT_VOICE)?.id ?? matching[0]?.id ?? fallback
    if (id) {
      set(panelState, { ...read(panelState), language: matching.length ? lang : null })
      pickVoice(id)
    }
  }
  // Keep an existing speed visible even when it comes from the longer Settings list.
  const rateOptions = RATES.filter((r) => PANEL_RATES.has(r.value) || r.value === s.rate)
  const workspaces = [...new Set(history.entries.map((e) => e.workspace).filter((w): w is string => !!w))].sort()
  const workspace = view.workspace === 'all' || workspaces.includes(view.workspace) ? view.workspace : 'all'
  const shown = history.entries.filter(
    (e) => (view.who === 'all' || e.role === view.who) && (workspace === 'all' || e.workspace === workspace)
  )

  const playing = activity.playback.phase === 'playing'
  const preparing = !playing && (activity.playback.phase === 'loading' || activity.requested !== null)
  const setupStatus = <SetupView setup={activity.setup} voice={s.voice} preparing={activity.preparingVoice} />

  return (
    <Box height="100%" gap="sm">
      <Row gap="sm" align="center">
        <Heading level={2}>AgentVoice</Heading>
        <List label="Automatic readback">
          <ListItem onPress={() => void savePatch({ enabled: !s.enabled })}>
            <Row gap="xs" align="center">
              <Text size="xs" muted>Auto-read</Text>
              <Badge tone={s.enabled ? 'success' : 'neutral'}>{s.enabled ? 'ON' : 'OFF'}</Badge>
            </Row>
          </ListItem>
        </List>
      </Row>
      <Box align="stretch" shrink={false}>
        <Tabs label="Pages" value={screen} onChange={navigate}>
          <Tab value="Player" label="Player" icon="play" />
          <Tab value="History" label="History" icon="book" />
          <Tab value="Settings" label="Settings" icon="settings" />
        </Tabs>
      </Box>
      <Box grow minHeight={0} scroll="y" gap="md" key={screen}>
      {s.notice ? (
        <Text size="xs" tone="success">
          {s.notice}
        </Text>
      ) : null}
      {s.error ? (
        <Text size="xs" tone="danger">
          {s.error}
        </Text>
      ) : null}

      {screen !== 'Settings' || !view.voiceOpen ? setupStatus : null}
      {screen === 'Settings' ? <Stack gap="md">
      <Section
        title="Voice"
        summary={displayName(s.voice)}
        open={view.voiceOpen}
        onToggle={(open) => updateView({ voiceOpen: open })}
      >
        <Box background="card" radius="lg" padding="md" gap="sm">
          <Select
            label="Engine"
            value={engine}
            options={engines}
            onChange={changeEngine}
          />
          <Select
            label="Language"
            value={lang}
            options={languageOptions}
            onChange={(code) => {
              set(panelState, { ...read(panelState), language: code })
              // Moving a multilingual voice between its two lists keeps it.
              const list = choices(code)
              if (list.some(v => v.value === s.voice)) return
              const first = list.find(v => !v.value.startsWith(DIVIDER))
              if (first) pickVoice(first.value)
            }}
          />
            <Row gap="xs" align="center"><Box grow minWidth={0}>
            <Select
              label="Voice"
              value={s.voice}
              options={voiceChoices}
              onChange={(voice) => {
                if (!voice.startsWith(DIVIDER)) pickVoice(voice)
              }}
            />
            </Box>
            <IconButton icon="play" label="Try this voice" size="sm" variant="outline" onPress={() => void testVoice()} disabled={s.busy !== null} />
            <IconButton icon="star" label={saved ? 'Remove favourite' : 'Add favourite'} size="sm" variant={saved ? 'solid' : 'outline'}
              onPress={() => updateView({ favourites: saved ? favourites.filter(v => v !== s.voice) : [...favourites, s.voice] })} />
            </Row>
          {quick.length ? <Box maxHeight={96} scroll="y">
            <Row wrap gap="xs">
              {quick.map(id => <Button key={id} icon="star" size="sm" variant={id === s.voice ? 'solid' : 'ghost'}
                onPress={() => pickVoice(id)}>{displayName(id)}</Button>)}
            </Row>
          </Box> : null}
          {setupStatus}
          {edge && view.edgeNoticeClosedFor !== s.voice ? (
            <Row gap="xs" align="start">
              <Box grow>
                <Text size="xs" tone="warning">
                  Edge sends text to Microsoft's free online service. Playback may lag or cut out. Piper runs locally.
                </Text>
              </Box>
              <IconButton icon="close" label="Hide this notice" variant="ghost" onPress={() => updateView({ edgeNoticeClosedFor: s.voice })} />
            </Row>
          ) : null}
        </Box>
      </Section>

      <Section title="Options" open={view.optionsOpen} onToggle={(open) => {
        if (!open && read(cleanup).phase === 'confirm') set(cleanup, { phase: 'idle' })
        updateView({ optionsOpen: open })
      }}>
        <Stack gap="sm">
          <OptionSwitch
            label="Current workspace only"
            hint="Skip replies from other workspaces."
            checked={s.focusedWorkspaceOnly}
            onChange={(checked) => void savePatch({ focusedWorkspaceOnly: checked })}
          />
          <OptionSwitch
            label="Skip background runs"
            hint="Automations, subagents and NO_REPLY turns."
            checked={s.muteBackground}
            onChange={(checked) => void savePatch({ muteBackground: checked })}
          />
          <OptionSwitch
            label="Flags in the language list"
            hint="Shows an emoji flag next to each language."
            checked={view.flags === true}
            onChange={(checked) => updateView({ flags: checked })}
          />
          <OptionSwitch
            label="Read links and IDs"
            hint="Otherwise links, commit hashes and IDs are left out."
            checked={s.readLinksAndIds}
            onChange={(checked) => void savePatch({ readLinksAndIds: checked })}
          />
          <OptionSwitch
            label="Include OpenCode"
            hint="Installs a small AgentVoice add-on in OpenCode."
            checked={s.opencodeIntegration}
            onChange={(checked) => void savePatch({ opencodeIntegration: checked })}
          />
          <Text muted size="xs">
            Changes save automatically.
          </Text>
          <CleanupAction />
          <Row justify="center">
            <Button variant="ghost" size="sm" tooltip="A verse" onPress={() => void speakVerse()}>✝</Button>
          </Row>
        </Stack>
      </Section>
      </Stack> : screen === 'History' ? <Stack gap="sm">
          <Row align="center" justify="between">
            <Switch label="Save history" checked={s.recordHistory} onChange={(recordHistory) => void savePatch({ recordHistory })} />
            <Button size="sm" variant="outline" disabled={!history.entries.length} onPress={() => void playbackRequest('voice.clearHistory')}>Clear history</Button>
          </Row>
          <RadioGroup
            label="Who"
            labelHidden
            orientation="horizontal"
            value={view.who}
            options={[
              { value: 'all', label: 'All' },
              { value: 'assistant', label: 'Agent' },
              { value: 'user', label: 'Me' }
            ]}
            onChange={(who) => updateView({ who: who as Who })}
          />
          <Select
            label="Workspace"
            labelHidden
            value={workspace}
            options={[{ value: 'all', label: 'All workspaces' }, ...workspaces.map((w) => ({ value: w, label: w }))]}
            onChange={(w) => updateView({ workspace: w })}
          />
          {history.entries.length === 0 ? (
            <Text muted size="xs">
              {s.recordHistory ? 'History starts with the first agent reply.' : 'Turn on Save history to keep new messages.'}
            </Text>
          ) : shown.length === 0 ? (
            <Text muted size="xs">
              No messages match these filters.
            </Text>
          ) : (
            shown.map((entry) => (
              <Stack key={entry.id} gap="xs">
                <Row justify="between" align="center">
                  <Box grow>
                    <Row gap="xs" align="center">
                      <Badge tone={entry.role === 'user' ? 'accent' : 'success'}>{entry.role === 'user' ? 'Me' : 'Agent'}</Badge>
                      {entry.workspace ? (
                        <Text muted size="xs" truncate>
                          {entry.workspace}
                        </Text>
                      ) : null}
                    </Row>
                  </Box>
                  <EntryButton entry={entry} activity={activity} />
                </Row>
                {entry.source || entry.timestamp ? (
                  <Row justify="between" align="center">
                    <Text size="xs" muted truncate>{entry.source || ''}</Text>
                    {entry.timestamp ? <RelativeTime muted at={entry.timestamp} /> : null}
                  </Row>
                ) : null}
                <Text muted size="xs">
                  {previewText(entry.text)}
                </Text>
              </Stack>
            ))
          )}
      </Stack> : <Stack gap="md">
      <Stack gap="sm">
        <SectionTitle>Read again</SectionTitle>
        <Row gap="xs" wrap>
          <Button icon="agent" tone="accent" variant="solid" size="sm" onPress={() => void speakLast('assistant')}>
            Agent's last reply
          </Button>
          <Button variant="outline" size="sm" onPress={() => void speakLast('user')}>
            My last prompt
          </Button>
        </Row>
      </Stack>

      <Stack gap="sm">
        <SectionTitle>Read selected text</SectionTitle>
        <Row align="center" gap="sm">
          <Button icon="play" variant="outline" size="sm" onPress={() => void speakSelection()}>
            Read
          </Button>
          <Text muted size="xs">Copy any text, then press Read.</Text>
        </Row>
        {activity.platform === 'linux' ? (
          <Text muted size="xs">
            The current selection works without copying.
          </Text>
        ) : null}
      </Stack>

      {activity.playback.phase === 'playing' ? (
        <Transcript playback={activity.playback} />
      ) : last && s.recordHistory && !activity.requested && activity.playback.phase === 'idle' ? (
        <Stack gap="sm">
          <Row justify="between" align="center">
            <SectionTitle>Latest saved reply</SectionTitle>
            {last.timestamp ? <RelativeTime muted at={last.timestamp} /> : null}
          </Row>
          {last.workspace ? <Text muted size="xs">{last.workspace}</Text> : null}
          <Text size="sm">{last.text}</Text>
        </Stack>
      ) : null}
      </Stack>}
      </Box>
      <Box shrink={false} background="accent" radius="lg" padding="md" gap="sm">
        <Row gap="sm" align="center">
          <Box radius="full" background="accent" shrink={false}>
            {playing ? (
              <Button variant="solid" tone="accent" tooltip={activity.playback.paused ? 'Resume' : 'Pause'}
                onPress={() => void playbackRequest(activity.playback.paused ? 'voice.resume' : 'voice.pause')}>
                {activity.playback.paused ? '▶︎' : '❚❚'}
              </Button>
            ) : preparing ? <Spinner label="Preparing" labelHidden /> : (
              <Button variant="solid" tone="accent" tooltip="Read last reply" onPress={() => void speakLast('assistant')}>▶︎</Button>
            )}
          </Box>
          <Box grow minWidth={0}>
            <Text weight="semibold" truncate>{playing ? (activity.playback.paused ? 'Paused' : 'Now reading') : preparing ? 'Preparing' : 'Last reply'}</Text>
            <Text size="xs" muted truncate>{displayName(s.voice)}</Text>
          </Box>
          <Toolbar label="Playback options" gap="xs">
            <IconButton icon="gauge" label="Speed" size="sm" variant={open === 'speed' ? 'solid' : 'ghost'}
              onPress={() => set(drawer, open === 'speed' ? null : 'speed')} />
            <IconButton icon="activity" label="Volume" size="sm" variant={open === 'volume' ? 'solid' : 'ghost'}
              onPress={() => set(drawer, open === 'volume' ? null : 'volume')} />
            <IconButton icon="bot" label="Voice" size="sm" variant={open === 'voice' ? 'solid' : 'ghost'}
              onPress={() => set(drawer, open === 'voice' ? null : 'voice')} />
          </Toolbar>
        </Row>
        {open === 'speed' ? <Select label="Speed" value={s.rate} options={rateOptions} onChange={(rate) => void savePatch({ rate })} /> : null}
        {open === 'volume' ? (
          <Slider label="Volume" value={s.volume} min={0} max={100} step={5} showValue onChange={(volume) => void savePatch({ volume })} />
        ) : null}
        {open === 'voice' ? (
          <Select label="Voice" value={s.voice} options={voiceChoices}
            onChange={(voice) => { if (!voice.startsWith(DIVIDER)) pickVoice(voice) }} />
        ) : null}
        <PlaybackView activity={activity} busy={s.busy !== null} />
      </Box>
    </Box>
  )
}

/** A section that folds away: the whole title line toggles it, with a marker on the right. */
function Section(props: { title: string; summary?: string; open: boolean; onToggle: (open: boolean) => void; children?: OrcaNode }) {
  return (
    <Stack gap="sm">
      <List label={props.title}>
        <ListItem onPress={() => props.onToggle(!props.open)}>
          <Row gap="sm" justify="between" align="center">
            <SectionTitle>{props.title}</SectionTitle>
            {!props.open && props.summary ? (
              <Box grow>
                <Text muted size="xs" truncate>{props.summary}</Text>
              </Box>
            ) : null}
            <Heading level={2}>{props.open ? '−' : '+'}</Heading>
          </Row>
        </ListItem>
      </List>
      {props.open ? props.children : null}
    </Stack>
  )
}

/** The one title style for panel sections. */
function SectionTitle({ children }: { children: string }) {
  return (
    <Text weight="semibold" size="sm">
      {children}
    </Text>
  )
}

function OptionSwitch(props: { label: string; hint: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <Stack gap="xs">
      <Switch label={props.label} checked={props.checked} onChange={props.onChange} />
      <Text muted size="xs">
        {props.hint}
      </Text>
    </Stack>
  )
}
