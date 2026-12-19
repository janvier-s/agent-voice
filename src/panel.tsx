import {
  atom,
  Badge,
  Box,
  Button,
  Field,
  Heading,
  List,
  ListItem,
  IconButton,
  Progress,
  RadioGroup,
  Row,
  Select,
  Slider,
  Spinner,
  Stack,
  Switch,
  Text,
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
  defaultVoiceForLanguage,
  isLocal,
  languageForVoice,
  languageLabel,
  languageOptionLabel,
  languagesWithVoices,
  voiceOptions,
  DIVIDER,
  voicesForLanguage
} from './voices'
import { ACTIVITY_KEY, HISTORY_KEY, type Activity, type HistoryEntry, type PlaybackStatus, type SetupStatus } from './protocol'

type Config = {
  enabled: boolean
  voice: string
  rate: string
  volume: number
  muteBackground: boolean
  opencodeIntegration: boolean
  focusedWorkspaceOnly: boolean
}

const DEFAULTS: Config = {
  enabled: true,
  voice: DEFAULT_VOICE,
  rate: '-5%',
  volume: 100,
  muteBackground: true,
  opencodeIntegration: true,
  focusedWorkspaceOnly: true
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
  set(activityState, { ...read(activityState), requested: { entry } })
}

function voiceName(voiceId: string | undefined): string {
  return VOICES.find((v) => v.id === voiceId)?.label ?? (voiceId ?? '').replace(/^piper:/, '')
}

/** Recent prompts and replies, published by the worker whenever the history file changes. */
const historyState = atom<HistoryState>(HISTORY_KEY, { entries: [] }, { persist: 'storage' })

function readConfig(): Config {
  const s = read(panelState)
  return {
    enabled: s.enabled,
    voice: s.voice,
    rate: s.rate,
    volume: s.volume,
    muteBackground: s.muteBackground,
    opencodeIntegration: s.opencodeIntegration,
    focusedWorkspaceOnly: s.focusedWorkspaceOnly
  }
}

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
    voice,
    rate: typeof values.rate === 'string' && RATE_VALUES.includes(values.rate) ? values.rate : DEFAULTS.rate,
    volume: Math.max(0, Math.min(100, Math.round(asNumber(values.volume, current.volume)))),
    muteBackground: asBoolean(values.muteBackground, current.muteBackground),
    opencodeIntegration: asBoolean(values.opencodeIntegration, current.opencodeIntegration),
    focusedWorkspaceOnly: asBoolean(values.focusedWorkspaceOnly, current.focusedWorkspaceOnly)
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


async function speakRequest(
  name: 'voice.speakEntry' | 'voice.speakSelection' | 'voice.speakLast',
  input: unknown | undefined,
  fallback: string
): Promise<void> {
  try {
    const answer = (input === undefined
      ? await plugin.request(name as 'voice.speakSelection')
      : await plugin.request(name as 'voice.speakEntry', input as { id: string })) as {
      ok?: boolean
      message?: string
    }
    set(panelState, {
      ...read(panelState),
      notice: answer?.message || fallback,
      error: answer?.ok === false ? (answer.message || fallback) : null
    })
  } catch (err) {
    set(panelState, { ...read(panelState), notice: null, error: `Readback failed: ${String(err)}` })
  }
}

function speakEntry(id: string): Promise<void> {
  markReadRequested(id)
  return speakRequest('voice.speakEntry', { id }, 'Reading the selected message aloud.')
}

function speakSelection(): Promise<void> {
  markReadRequested()
  return speakRequest('voice.speakSelection', undefined, 'Reading the selected text aloud.')
}

function speakLast(role: 'user' | 'assistant'): Promise<void> {
  markReadRequested()
  return speakRequest(
    'voice.speakLast',
    { role },
    role === 'user' ? 'Reading the last prompt aloud.' : 'Reading the last reply aloud.'
  )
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
    const answer = await plugin.request('voice.stop')
    set(panelState, {
      ...read(panelState),
      busy: null,
      notice: answer.stopped ? answer.message : 'Nothing is playing right now.',
      error: null
    })
  } catch (err) {
    set(panelState, { ...read(panelState), busy: null, error: `Stop failed: ${String(err)}` })
  }
}

function pickVoice(voice: string, notice?: string): void {
  if (isLocal(voice)) set(activityState, { ...read(activityState), preparingVoice: voice })
  // A newly picked Edge voice shows its notice again, even if it was closed before.
  if (read(viewState).edgeNoticeClosedFor) updateView({ edgeNoticeClosedFor: null })
  void savePatch({ voice }, notice)
}

/** Install and download progress for local voices, shown under the voice picker. */
function SetupView({ setup, voice, preparing }: { setup: SetupStatus; voice: string; preparing: string | null }) {
  const name = voiceName(setup.voice ?? voice)
  if (setup.phase === 'installing') {
    return <Spinner label="Installing the local voice engine (one time only)…" />
  }
  if (setup.phase === 'downloading') {
    const percent = Math.round((setup.progress ?? 0) * 100)
    return <Progress label={`Downloading ${name} voice… ${percent}%`} value={percent} />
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
    status = <Spinner label={waitingForSetup ? 'Waiting for the voice to finish downloading…' : 'Preparing speech…'} />
  }
  if (!status) return null
  const playing = playback.phase === 'playing'
  return (
    <Stack gap="xs">
      <Row gap="sm" align="center" justify="between">
        <Box grow>{status}</Box>
        <Row gap="xs" align="center">
          {playing ? (
            playback.paused ? (
              <IconButton icon="play" label="Resume" variant="outline" onPress={() => void playbackRequest('voice.resume')} />
            ) : (
              <IconButton icon="pause" label="Pause" variant="outline" onPress={() => void playbackRequest('voice.pause')} />
            )
          ) : null}
          <IconButton icon="stop" label="Stop" variant="outline" onPress={() => void stopVoice()} disabled={busy} />
        </Row>
      </Row>
      {playback.preview ? (
        <Text muted size="xs">
          {playback.preview}
        </Text>
      ) : null}
    </Stack>
  )
}

type Who = 'all' | 'assistant' | 'user'
type ViewState = {
  voiceOpen: boolean
  optionsOpen: boolean
  who: Who
  workspace: string
  /** History list shown (default) or folded away. */
  historyOpen?: boolean
  /** Show Microsoft Edge (online) voices; off by default, Piper only. */
  edgeVoices?: boolean
  /** Emoji flags in the language list. */
  flags?: boolean
  /** Edge voice whose notice was closed; picking another Edge voice shows it again. */
  edgeNoticeClosedFor?: string | null
}

/** Which sections are open and how the history is filtered, kept across panel reloads. */
const VIEW_DEFAULTS: ViewState = { voiceOpen: false, optionsOpen: false, who: 'all', workspace: 'all', edgeVoices: false }

const viewState = atom<ViewState>('view', VIEW_DEFAULTS, {
  persist: 'plugin',
  // Version 2: Edge voices became opt-in, so earlier panels start with them off.
  version: 2,
  migrate: (stored) => ({ ...VIEW_DEFAULTS, ...(stored as Partial<ViewState>), edgeVoices: false })
})

function updateView(patch: Partial<ViewState>): void {
  set(viewState, { ...read(viewState), ...patch })
}

async function playbackRequest(name: 'voice.pause' | 'voice.resume'): Promise<void> {
  try {
    const answer = await plugin.request(name)
    set(panelState, { ...read(panelState), notice: null, error: answer.ok ? null : answer.message })
  } catch (err) {
    set(panelState, { ...read(panelState), error: `${name === 'voice.pause' ? 'Pause' : 'Resume'} failed: ${String(err)}` })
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
      <Button icon="play" variant="outline" size="sm" onPress={() => void playbackRequest('voice.resume')}>
        Resume
      </Button>
    ) : (
      <Button icon="pause" variant="outline" size="sm" onPress={() => void playbackRequest('voice.pause')}>
        Pause
      </Button>
    )
  }
  return (
    <Button variant="outline" size="sm" onPress={() => void speakEntry(entry.id)}>
      Read
    </Button>
  )
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(settings.onDidChange(() => void reloadFromSettings()))
  void reloadFromSettings()
}

export default function Panel() {
  const s = read(panelState)
  const history = read(historyState)
  const activity = read(activityState)
  const view = read(viewState)
  // Edge voices are opt-in; a voice already set to Edge (e.g. from the CLI) still shows.
  const edge = view.edgeVoices === true || !isLocal(s.voice)
  const lang = languageForVoice(s.voice, s.language)
  const languageOptions = languagesWithVoices(edge).map((l) => ({
    value: l.code,
    label: languageOptionLabel(l.code, view.flags === true)
  }))
  const listed = voiceOptions(lang, edge)
  const voiceChoices = listed.length ? listed : [{ value: s.voice, label: s.voice }]
  const rateOptions = RATES.map((r) => ({ value: r.value, label: r.label }))
  const workspaces = [...new Set(history.entries.map((e) => e.workspace).filter((w): w is string => !!w))].sort()
  const workspace = view.workspace === 'all' || workspaces.includes(view.workspace) ? view.workspace : 'all'
  const shown = history.entries.filter(
    (e) => (view.who === 'all' || e.role === view.who) && (workspace === 'all' || e.workspace === workspace)
  )

  return (
    <Stack gap="lg">
      <Stack gap="xs">
        <Row gap="sm" align="center">
          <Heading level={2}>AgentVoice</Heading>
          <Badge tone={s.enabled ? 'success' : 'neutral'}>{s.enabled ? 'ON' : 'OFF'}</Badge>
        </Row>
        <Text muted size="xs">
          Speak replies from Antigravity, Claude Code, Codex and OpenCode.
        </Text>
      </Stack>

      <PlaybackView activity={activity} busy={s.busy !== null} />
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

      <Section title="Voice" open={view.voiceOpen} onToggle={(open) => updateView({ voiceOpen: open })}>
        <Stack gap="md">
          <OptionSwitch
            label="Edge voices"
            hint="Microsoft's online voices: more natural, but they can be slow or cut out."
            checked={edge}
            onChange={(checked) => setEdgeVoices(checked, lang)}
          />
          <Field label="Language">
            <Select
              label="Language"
              labelHidden
              value={lang}
              options={languageOptions}
              onChange={(code) => {
                set(panelState, { ...read(panelState), language: code })
                // Moving a multilingual voice between its two lists keeps it.
                if (voicesForLanguage(code, edge).some((v) => v.id === s.voice)) return
                const first = defaultVoiceForLanguage(code)
                pickVoice(first, `Voice set to ${languageLabel(code)}.`)
              }}
            />
          </Field>
          <Field label="Voice">
            <Select
              label="Voice"
              labelHidden
              value={s.voice}
              options={voiceChoices}
              onChange={(voice) => {
                if (!voice.startsWith(DIVIDER)) pickVoice(voice)
              }}
            />
          </Field>
          <Row>
            <Button icon="play" variant="outline" size="sm" onPress={() => void testVoice()} disabled={s.busy !== null}>
              Try this voice
            </Button>
          </Row>
          <SetupView setup={activity.setup} voice={s.voice} preparing={activity.preparingVoice} />
          {!isLocal(s.voice) && view.edgeNoticeClosedFor !== s.voice ? (
            <Row gap="xs" align="start">
              <Box grow>
                <Text size="xs" tone="warning">
                  Edge voices sound the most natural but come from Microsoft's free online service, which can be slow or
                  cut out. Piper voices run on this computer and always start at once.
                </Text>
              </Box>
              <IconButton icon="close" label="Hide this notice" variant="ghost" onPress={() => updateView({ edgeNoticeClosedFor: s.voice })} />
            </Row>
          ) : null}
          <Field label="Speed">
            <Select label="Speed" labelHidden value={s.rate} options={rateOptions} onChange={(rate) => void savePatch({ rate })} />
          </Field>
          <Slider
            label="Volume"
            value={s.volume}
            min={0}
            max={100}
            step={5}
            showValue
            onChange={(volume) => void savePatch({ volume })}
          />
        </Stack>
      </Section>

      <Stack gap="sm">
        <SectionTitle>Read again</SectionTitle>
        <Row gap="xs" wrap>
          <Button variant="outline" size="sm" onPress={() => void speakLast('assistant')}>
            Agent's last reply
          </Button>
          <Button variant="outline" size="sm" onPress={() => void speakLast('user')}>
            My last prompt
          </Button>
        </Row>
      </Stack>

      <Stack gap="sm">
        <SectionTitle>Read selected text</SectionTitle>
        <Row>
          <Button icon="play" size="sm" onPress={() => void speakSelection()}>
            Read
          </Button>
        </Row>
        <Text muted size="xs">
          Copy any text, then press Read.
        </Text>
        {activity.platform === 'linux' ? (
          <Text muted size="xs">
            The current selection works without copying.
          </Text>
        ) : null}
      </Stack>

      <Section title="History" open={view.historyOpen !== false} onToggle={(open) => updateView({ historyOpen: open })}>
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
              Replies and prompts appear here once an agent answers.
            </Text>
          ) : shown.length === 0 ? (
            <Text muted size="xs">
              No messages match these filters.
            </Text>
          ) : (
            shown.map((entry) => (
              <Stack key={entry.id} gap="xs">
                <Row justify="between" align="center">
                  <Row gap="xs" align="center">
                    <Badge tone={entry.role === 'user' ? 'accent' : 'success'}>{entry.role === 'user' ? 'Me' : 'Agent'}</Badge>
                    {entry.workspace ? (
                      <Text muted size="xs">
                        {entry.workspace}
                      </Text>
                    ) : null}
                  </Row>
                  <EntryButton entry={entry} activity={activity} />
                </Row>
                <Text muted size="xs">
                  {previewText(entry.text)}
                </Text>
              </Stack>
            ))
          )}
      </Section>

      <Section title="Options" open={view.optionsOpen} onToggle={(open) => updateView({ optionsOpen: open })}>
        <Stack gap="sm">
          <OptionSwitch
            label="Read replies aloud"
            hint="Speak each final reply as it arrives."
            checked={s.enabled}
            onChange={(checked) => void savePatch({ enabled: checked }, checked ? 'Readback is on.' : 'Readback is paused.')}
          />
          <OptionSwitch
            label="Only the workspace I'm in"
            hint="Stay quiet for agents in other workspaces."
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
            label="Include OpenCode"
            hint="Installs a small AgentVoice add-on in OpenCode."
            checked={s.opencodeIntegration}
            onChange={(checked) => void savePatch({ opencodeIntegration: checked })}
          />
          <Text muted size="xs">
            Changes save immediately. All settings also live in Settings → Plugins → AgentVoice.
          </Text>
        </Stack>
      </Section>
    </Stack>
  )
}

/** Turns Edge voices on or off; turning them off moves an Edge voice to a local one. */
function setEdgeVoices(on: boolean, lang: string): void {
  updateView({ edgeVoices: on })
  const voice = read(panelState).voice
  if (on || isLocal(voice)) return
  const local = voicesForLanguage(lang, false)[0]?.id ?? DEFAULT_VOICE
  pickVoice(local, `Edge voices hidden. Voice set to ${voiceName(local)}.`)
}

/** A section that folds away: the whole title line toggles it, with a marker on the right. */
function Section(props: { title: string; open: boolean; onToggle: (open: boolean) => void; children?: OrcaNode }) {
  return (
    <Stack gap="sm">
      <List label={props.title}>
        <ListItem onPress={() => props.onToggle(!props.open)}>
          <Row justify="between" align="center">
            <SectionTitle>{props.title}</SectionTitle>
            <Text muted size="sm">
              {props.open ? '▾' : '▸'}
            </Text>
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
