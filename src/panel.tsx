import {
  atom,
  Badge,
  Button,
  Card,
  Field,
  Heading,
  Row,
  Select,
  Slider,
  Stack,
  Switch,
  Text,
  plugin,
  read,
  set,
  settings,
  type PanelContext
} from 'orca'
import {
  LANGUAGES,
  RATES,
  RATE_VALUES,
  defaultVoiceForLanguage,
  languageLabel,
  voiceLang,
  voicesForLanguage
} from './voices'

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
  voice: 'en-US-AndrewMultilingualNeural',
  rate: '-10%',
  volume: 100,
  muteBackground: true,
  opencodeIntegration: true,
  focusedWorkspaceOnly: true
}

type PanelState = Config & {
  busy: 'test' | 'stop' | null
  notice: string | null
  error: string | null
}

const panelState = atom<PanelState>({
  ...DEFAULTS,
  busy: null,
  notice: null,
  error: null
})

type HistoryEntry = {
  id: string
  role: 'user' | 'assistant'
  text: string
  source?: string
  timestamp?: number
}

type HistoryState = { entries: HistoryEntry[]; loading: boolean }

const historyState = atom<HistoryState>({ entries: [], loading: false })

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

async function loadHistory(): Promise<void> {
  set(historyState, { ...read(historyState), loading: true })
  try {
    const answer = (await plugin.request('voice.history')) as { entries?: HistoryEntry[] }
    set(historyState, { entries: Array.isArray(answer?.entries) ? answer.entries : [], loading: false })
  } catch {
    set(historyState, { entries: [], loading: false })
  }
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
  return speakRequest('voice.speakEntry', { id }, 'Reading the selected message aloud.')
}

function speakSelection(): Promise<void> {
  return speakRequest('voice.speakSelection', undefined, 'Reading the selected text aloud.')
}

function speakLast(role: 'user' | 'assistant'): Promise<void> {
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

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(settings.onDidChange(() => void reloadFromSettings()))
  void reloadFromSettings()
  void loadHistory()
}

export default function Panel() {
  const s = read(panelState)
  const history = read(historyState)
  const lang = voiceLang(s.voice)
  const languageOptions = LANGUAGES.map((l) => ({ value: l.code, label: l.label }))
  const voiceItems = voicesForLanguage(lang)
  const voiceOptions = (voiceItems.length ? voiceItems : [{ id: s.voice, label: s.voice, gender: 'Female' }]).map((v) => ({
    value: v.id,
    label: `${v.label} (${v.gender})`
  }))
  const rateOptions = RATES.map((r) => ({ value: r.value, label: r.label }))

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="sm" align="center">
          <Heading level={2}>AgentVoice</Heading>
          <Badge tone={s.enabled ? 'success' : 'neutral'}>{s.enabled ? 'ON' : 'OFF'}</Badge>
        </Row>
      </Row>

      <Text muted size="xs">
        Reads final assistant replies aloud with Microsoft Edge neural voices.
      </Text>

      <Card title="Readback" description="Speak replies from Antigravity, Claude Code, Codex and OpenCode.">
        <Stack gap="sm">
          <Switch
            label="Read replies aloud"
            checked={s.enabled}
            onChange={(checked) => void savePatch({ enabled: checked }, checked ? 'Voice readback enabled.' : 'Voice readback paused.')}
          />
          <Switch
            label="OpenCode reply readback"
            checked={s.opencodeIntegration}
            onChange={(checked) => void savePatch({ opencodeIntegration: checked }, checked ? 'OpenCode integration enabled.' : 'OpenCode integration disabled.')}
          />
          <Switch
            label="Focused workspace only"
            checked={s.focusedWorkspaceOnly}
            onChange={(checked) => void savePatch({ focusedWorkspaceOnly: checked }, checked ? 'Only the focused workspace will be read aloud.' : 'All workspaces will be read aloud.')}
          />
          <Text muted size="xs">
            Turn off to read all workspaces. Orca does not expose exact chat-tab focus to plugins.
          </Text>
          <Switch
            label="Mute background runs"
            checked={s.muteBackground}
            onChange={(checked) => void savePatch({ muteBackground: checked })}
          />
          <Text muted size="xs">
            Skips scheduled automations, subagents, observer sessions and NO_REPLY turns.
          </Text>
        </Stack>
      </Card>

      <Card title="Voice & playback">
        <Stack gap="md">
          <Field label="Language">
            <Select
              label="Language"
              labelHidden
              value={lang}
              options={languageOptions}
              onChange={(code) => {
                const first = defaultVoiceForLanguage(code)
                void savePatch({ voice: first }, `Voice set to ${languageLabel(code)}.`)
              }}
            />
          </Field>
          <Field label="Voice">
            <Select
              label="Voice"
              labelHidden
              value={s.voice}
              options={voiceOptions}
              onChange={(voice) => void savePatch({ voice })}
            />
          </Field>
          <Field label="Speed">
            <Select
              label="Speed"
              labelHidden
              value={s.rate}
              options={rateOptions}
              onChange={(rate) => void savePatch({ rate })}
            />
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
      </Card>

      <Card title="Read again" description="Read a recent reply or prompt, or the text on your clipboard.">
        <Stack gap="sm">
          {history.entries.length === 0 ? (
            <Text muted size="xs">
              {history.loading ? 'Loading recent messages…' : 'Recent replies and prompts will appear here after they are captured.'}
            </Text>
          ) : (
            history.entries.map((entry) => (
              <Stack key={entry.id} gap="xs">
                <Row justify="between" align="center">
                  <Badge tone={entry.role === 'user' ? 'accent' : 'success'}>
                    {entry.role === 'user' ? 'You' : 'Agent'}
                  </Badge>
                  <Button variant="outline" size="sm" onPress={() => void speakEntry(entry.id)}>
                    Read
                  </Button>
                </Row>
                <Text muted size="xs">
                  {previewText(entry.text)}
                </Text>
              </Stack>
            ))
          )}
          <Row gap="xs" wrap>
            <Button variant="outline" size="sm" onPress={() => void speakLast('assistant')}>
              Read last reply
            </Button>
            <Button variant="outline" size="sm" onPress={() => void speakLast('user')}>
              Read last prompt
            </Button>
            <Button variant="outline" size="sm" onPress={() => void speakSelection()}>
              Read selected text
            </Button>
            <Button variant="outline" size="sm" onPress={() => void loadHistory()}>
              Refresh
            </Button>
          </Row>
          <Text muted size="xs">
            Selected text reads your clipboard: copy a selection first (Linux also reads the primary selection directly).
          </Text>
        </Stack>
      </Card>

      <Stack gap="xs">
        <Row gap="xs" wrap>
          <Button icon="play" onPress={() => void testVoice()} disabled={s.busy !== null}>
            Test voice
          </Button>
          <Button icon="stop" variant="outline" onPress={() => void stopVoice()} disabled={s.busy !== null}>
            Stop speaking
          </Button>
        </Row>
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
        <Text muted size="xs">
          Changes save immediately. Full settings also live in Settings → Plugins → AgentVoice.
        </Text>
      </Stack>
    </Stack>
  )
}
