/**
 * Pure logic behind the HTML panel (panel/panel.ts): settings and view parsing, the player,
 * transcript and history view models, voice picker options and the autoscroll decision.
 * No DOM here, so it runs under `orca plugin test`.
 */
import {
  DEFAULT_VOICE,
  DIVIDER,
  RATES,
  RATE_VALUES,
  VOICES,
  isLocal,
  languageForVoice,
  languageFlag,
  languageLabel,
  languagesWithVoices,
  voiceGender,
  voiceOptions,
  voicesForLanguage
} from './voices.ts'
import { pickVerse, verseSpeech } from './verses.ts'
import type { Activity, HistoryEntry, PlaybackStatus, QueuedReply, QuietMode, SetupStatus } from './protocol.ts'

export type Config = {
  enabled: boolean
  recordHistory: boolean
  voice: string
  rate: string
  volume: number
  muteBackground: boolean
  opencodeIntegration: boolean
  focusedWorkspaceOnly: boolean
  readLinksAndIds: boolean
  announceWorkspace: boolean
  readWhenSidebarHidden: boolean
  readTables: boolean
  readTechnicalOutput: boolean
  workspaceVoices: boolean
  keepNeuttsWarm: boolean
}

export const DEFAULTS: Config = {
  enabled: true,
  recordHistory: true,
  voice: DEFAULT_VOICE,
  rate: '-5%',
  volume: 100,
  muteBackground: true,
  opencodeIntegration: false,
  focusedWorkspaceOnly: true,
  readLinksAndIds: false,
  announceWorkspace: true,
  readWhenSidebarHidden: false,
  readTables: false,
  readTechnicalOutput: false,
  workspaceVoices: false,
  keepNeuttsWarm: false
}

const bool = (value: unknown, fallback: boolean) => (typeof value === 'boolean' ? value : fallback)

export function parseSettings(values: Record<string, unknown>, current: Config = DEFAULTS): Config {
  const volume = typeof values.volume === 'number' && Number.isFinite(values.volume) ? values.volume : current.volume
  return {
    enabled: bool(values.enabled, current.enabled),
    recordHistory: bool(values.recordHistory, current.recordHistory),
    voice: typeof values.voice === 'string' && values.voice.trim() ? values.voice : current.voice,
    rate: typeof values.rate === 'string' && RATE_VALUES.includes(values.rate) ? values.rate : DEFAULTS.rate,
    volume: Math.max(0, Math.min(100, Math.round(volume))),
    muteBackground: bool(values.muteBackground, current.muteBackground),
    opencodeIntegration: bool(values.opencodeIntegration, current.opencodeIntegration),
    focusedWorkspaceOnly: bool(values.focusedWorkspaceOnly, current.focusedWorkspaceOnly),
    readLinksAndIds: bool(values.readLinksAndIds, current.readLinksAndIds),
    announceWorkspace: bool(values.announceWorkspace, current.announceWorkspace),
    readWhenSidebarHidden: bool(values.readWhenSidebarHidden, current.readWhenSidebarHidden),
    readTables: bool(values.readTables, current.readTables),
    readTechnicalOutput: bool(values.readTechnicalOutput, current.readTechnicalOutput),
    workspaceVoices: bool(values.workspaceVoices, current.workspaceVoices),
    keepNeuttsWarm: bool(values.keepNeuttsWarm, current.keepNeuttsWarm)
  }
}

/**
 * The "Say the workspace name" switch. With Current workspace only on there is no other workspace
 * to name, so it shows off and disabled; the saved choice is kept for when that is turned off.
 */
export function announceSwitch(config: Config): { checked: boolean; disabled: boolean; hint: string } {
  const disabled = config.focusedWorkspaceOnly
  return {
    checked: !disabled && config.announceWorkspace,
    disabled,
    hint: disabled ? 'Not needed with Current workspace only.' : 'So you know where a reply comes from when several agents work at once.'
  }
}

export type Who = 'all' | 'assistant' | 'user'
export type Page = 'player' | 'history' | 'settings'
export type GenderFilter = 'all' | 'male' | 'female' | 'unspecified'

/** Panel-only preferences, kept in plugin storage under `VIEW_KEY`. */
export type ViewPrefs = {
  page: Page
  who: Who
  workspace: string
  favourites: string[]
  /** Edge voice whose notice was closed; picking another Edge voice shows it again. */
  edgeNoticeClosedFor: string | null
  /** Volume to restore when unmuting. */
  lastVolume: number
  /** Gender filter shared by the Settings and playback voice selectors. */
  voiceGender: GenderFilter
}

export const VIEW_KEY = 'panelView'
export const VIEW_DEFAULTS: ViewPrefs = {
  page: 'player',
  who: 'all',
  workspace: 'all',
  favourites: [],
  edgeNoticeClosedFor: null,
  lastVolume: 100,
  voiceGender: 'all'
}

export function parseView(value: unknown): ViewPrefs {
  const v = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const pages: Page[] = ['player', 'history', 'settings']
  const whos: Who[] = ['all', 'assistant', 'user']
  const genders: GenderFilter[] = ['all', 'male', 'female', 'unspecified']
  return {
    page: pages.includes(v.page as Page) ? (v.page as Page) : VIEW_DEFAULTS.page,
    who: whos.includes(v.who as Who) ? (v.who as Who) : VIEW_DEFAULTS.who,
    workspace: typeof v.workspace === 'string' ? v.workspace : 'all',
    favourites: Array.isArray(v.favourites) ? v.favourites.filter((f): f is string => typeof f === 'string') : [],
    edgeNoticeClosedFor: typeof v.edgeNoticeClosedFor === 'string' ? v.edgeNoticeClosedFor : null,
    lastVolume: typeof v.lastVolume === 'number' && v.lastVolume > 0 ? Math.min(100, v.lastVolume) : 100,
    voiceGender: genders.includes(v.voiceGender as GenderFilter) ? v.voiceGender as GenderFilter : 'all'
  }
}

export const EMPTY_ACTIVITY: Activity = {
  playback: { phase: 'idle' },
  setup: { phase: 'idle' },
  requested: null,
  preparingVoice: null,
  platform: '',
  extraVoices: [],
  disabledVoices: []
}

export function parseActivity(value: unknown): Activity {
  if (!value || typeof value !== 'object') return EMPTY_ACTIVITY
  const a = value as Partial<Activity>
  return {
    ...EMPTY_ACTIVITY,
    ...a,
    playback: a.playback && typeof a.playback === 'object' ? a.playback : { phase: 'idle' },
    setup: a.setup && typeof a.setup === 'object' ? a.setup : { phase: 'idle' },
    extraVoices: Array.isArray(a.extraVoices) ? a.extraVoices : [],
    disabledVoices: Array.isArray(a.disabledVoices)
      ? a.disabledVoices.filter((id): id is string => typeof id === 'string')
      : []
  }
}

export function parseHistory(value: unknown): HistoryEntry[] {
  const entries = value && typeof value === 'object' ? (value as { entries?: unknown }).entries : null
  return Array.isArray(entries) ? entries.filter((e): e is HistoryEntry => !!e && typeof e === 'object' && typeof e.id === 'string') : []
}

// ---------- voices ----------

export type Extra = NonNullable<Activity['extraVoices']>[number]
export type Engine = 'piper' | 'kokoro' | 'neutts' | 'system' | 'edge'
export type Option = { value: string; label: string; disabled?: boolean }
/** A select's contents: plain options, or labelled groups of them. */
export type OptionGroup = { label: string | null; options: Option[] }

export function engineOf(id: string, extras: readonly Extra[] = []): Engine {
  const extra = extras.find((v) => v.id === id)
  if (extra) return extra.engine
  if (id.startsWith('kokoro:')) return 'kokoro'
  if (id.startsWith('neutts:')) return 'neutts'
  if (id.startsWith('system:')) return 'system'
  return isLocal(id) ? 'piper' : 'edge'
}

export function voiceName(id: string | undefined, extras: readonly Extra[] = []): string {
  const extra = extras.find((v) => v.id === id)
  if (extra) return extra.label
  if (id?.startsWith('neutts:')) return id.slice(7).replace(/^./, (c) => c.toUpperCase())
  return VOICES.find((v) => v.id === id)?.label ?? (id ?? '').replace(/^piper:/, '')
}

/** A voice's name, with online voices marked. */
export function displayName(id: string, extras: readonly Extra[] = []): string {
  const extra = extras.find((v) => v.id === id)
  if (extra) return extra.label
  return engineOf(id, extras) === 'edge' ? `${voiceName(id)} • Edge` : voiceName(id)
}

export type VoiceLibraryEntry = {
  id: string
  label: string
  lang: string
  languageLabel: string
  engine: Engine
  gender: 'Male' | 'Female' | null
}

export type VoiceLibraryFilter = {
  query: string
  engine: string
  language: string
  gender: string
}

export function voiceLibraryGender(id: string): VoiceLibraryEntry['gender'] {
  return voiceGender(id)
}

export function filterVoiceLibrary(entries: readonly VoiceLibraryEntry[], filters: VoiceLibraryFilter): VoiceLibraryEntry[] {
  const query = filters.query.trim().toLocaleLowerCase()
  return entries.filter((entry) =>
    (filters.engine === 'all' || entry.engine === filters.engine)
    && (filters.language === 'all' || entry.lang === filters.language)
    && (filters.gender === 'all'
      || (filters.gender === 'unspecified' ? entry.gender === null : entry.gender === filters.gender))
    && (!query || `${entry.label} ${entry.id} ${entry.lang} ${entry.languageLabel} ${entry.engine}`.toLocaleLowerCase().includes(query))
  )
}

const ENGINE_LABELS: Record<Engine, string> = {
  neutts: 'NeuTTS',
  piper: 'Piper',
  kokoro: 'Kokoro',
  system: 'System voices',
  edge: 'Microsoft Edge (online)'
}

/** A language and its flag: a country code, or 'globe'. */
export type LanguageOption = Option & { flag: string }

export type VoicePicker = {
  engine: Engine
  engines: Option[]
  language: string
  languages: LanguageOption[]
  voices: OptionGroup[]
  favourite: boolean
  /** Favourites that can be picked from here (Edge ones only while Edge is the engine). */
  quick: Option[]
  edgeNotice: boolean
}

/** Splits `voiceOptions` dividers into groups, so a select can show them as optgroups. */
export function groupOptions(options: readonly { value: string; label: string }[]): OptionGroup[] {
  const groups: OptionGroup[] = []
  for (const o of options) {
    if (o.value.startsWith(DIVIDER)) groups.push({ label: o.label.replace(/[─\s]+$/, '').replace(/^[─\s]+/, ''), options: [] })
    else {
      if (!groups.length) groups.push({ label: null, options: [] })
      groups[groups.length - 1].options.push({ value: o.value, label: o.label })
    }
  }
  return groups.filter((g) => g.options.length)
}

export function voicePicker(
  config: Config, view: ViewPrefs, extras: readonly Extra[], languagePick: string | null, disabled: readonly string[] = []
): VoicePicker {
  const engine = engineOf(config.voice, extras)
  const edge = engine === 'edge'
  const engines = (Object.keys(ENGINE_LABELS) as Engine[])
    .filter((e) => e === engine || e === 'edge' || e === 'piper' || extras.some((v) => v.engine === e))
    .map((e) => ({ value: e, label: ENGINE_LABELS[e] }))
  const available = extras.filter((v) => v.engine === engine && !disabled.includes(v.id))
  const language = available.find((v) => v.id === config.voice)?.lang ?? languageForVoice(config.voice, languagePick)
  const codes = engine === 'kokoro' || engine === 'neutts' || engine === 'system'
    ? [...new Set(available.length ? available.map((v) => v.lang) : [language])]
    : [...new Set([
      ...languagesWithVoices(edge, disabled).map((l) => l.code).filter((code) => !edge || voicesForLanguage(code, true, disabled).some((v) => !isLocal(v.id))),
      ...available.map((v) => v.lang)
    ])]
  const listed = voiceChoices(engine, language, extras, disabled, view.voiceGender)
  const containsCurrent = listed.some((group) => group.options.some((option) => option.value === config.voice))
  const current = [{ label: view.voiceGender === 'all' ? null : 'Current voice', options: [{ value: config.voice, label: displayName(config.voice, extras) }] }]
  const voices = listed.length
    ? containsCurrent ? listed : [...current, ...listed]
    : current
  const quick = view.favourites
    .filter((v) => !disabled.includes(v) && (edge || engineOf(v, extras) !== 'edge'))
    .map((v) => ({ value: v, label: displayName(v, extras) }))
  return {
    engine,
    engines,
    language,
    languages: codes.map((code) => ({
      value: code,
      label: available.find((v) => v.lang === code)?.languageLabel ?? languageLabel(code),
      flag: languageFlag(code)
    })),
    voices,
    favourite: view.favourites.includes(config.voice),
    quick,
    edgeNotice: edge && view.edgeNoticeClosedFor !== config.voice
  }
}

function matchesGender(id: string, filter: GenderFilter): boolean {
  const gender = voiceGender(id)
  return filter === 'all' || (filter === 'unspecified' ? gender === null : gender?.toLowerCase() === filter)
}

export function voiceChoices(
  engine: Engine, language: string, extras: readonly Extra[], disabled: readonly string[] = [], gender: GenderFilter = 'all'
): OptionGroup[] {
  if (engine === 'kokoro' || engine === 'neutts' || engine === 'system') {
    const options = extras.filter((v) => v.engine === engine && v.lang === language && !disabled.includes(v.id) && matchesGender(v.id, gender))
      .map((v) => ({ value: v.id, label: v.label }))
    return options.length ? [{ label: null, options }] : []
  }
  const edge = engine === 'edge'
  const groups = groupOptions(voiceOptions(language, edge, edge, disabled))
    .map((group) => ({ ...group, options: group.options.filter((option) => matchesGender(option.value, gender)) }))
    .filter((group) => group.options.length)
  if (engine === 'piper') {
    const options = extras.filter((v) => v.engine === 'piper' && v.lang === language && !disabled.includes(v.id) && matchesGender(v.id, gender))
      .map((v) => ({ value: v.id, label: v.label }))
    if (options.length) groups.push({ label: 'Piper library', options })
  }
  return groups
}

/**
 * Type to search in a list, as native selects do: the next label starting with `query`. Repeating
 * one letter steps through its matches. Returns -1 when nothing matches.
 */
export function typeAhead(labels: readonly string[], query: string, from: number): number {
  const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
  const q = fold(query)
  if (!q || !labels.length) return -1
  const repeated = [...q].every((c) => c === q[0])
  const find = (text: string, start: number) => {
    for (let i = 0; i < labels.length; i++) {
      const at = (start + i + labels.length) % labels.length
      if (fold(labels[at]).startsWith(text)) return at
    }
    return -1
  }
  const whole = find(q, q.length === 1 ? from + 1 : Math.max(0, from))
  return whole < 0 && repeated ? find(q[0], from + 1) : whole
}

/** Voice to switch to for a new engine, keeping the language when it can. */
export function engineSwitch(
  next: Engine, language: string, extras: readonly Extra[], disabled: readonly string[] = [], gender: GenderFilter = 'all'
): { voice: string; language: string | null } | null {
  const pool = next === 'piper' || next === 'edge'
    ? [
      ...VOICES.filter((v) => engineOf(v.id, extras) === next),
      ...extras.filter((v) => next === 'piper' && v.engine === next)
    ].filter((v) => !disabled.includes(v.id))
    : extras.filter((v) => v.engine === next && !disabled.includes(v.id))
  const matching = pool.filter((v) => v.lang === language)
  const gendered = matching.filter((v) => matchesGender(v.id, gender))
  const preferred = gendered.length ? gendered : matching
  const fallback = next === engineOf(DEFAULT_VOICE) && !disabled.includes(DEFAULT_VOICE) ? DEFAULT_VOICE
    : (pool.find((v) => matchesGender(v.id, gender)) ?? pool[0])?.id
  const voice = preferred.find((v) => v.id === DEFAULT_VOICE)?.id ?? preferred[0]?.id ?? fallback
  return voice ? { voice, language: matching.length ? language : null } : null
}

/** Voice to switch to for a new language, or null when the current voice is in its list. */
export function languageSwitch(
  code: string, config: Config, extras: readonly Extra[], disabled: readonly string[] = [], gender: GenderFilter = 'all'
): string | null {
  const engine = engineOf(config.voice, extras)
  const gendered = voiceChoices(engine, code, extras, disabled, gender)
  const groups = gendered.length ? gendered : voiceChoices(engine, code, extras, disabled)
  const all = groups.flatMap((g) => g.options)
  if (all.some((v) => v.value === config.voice)) return null
  return all[0]?.value ?? null
}

/** Local voices are installed on first use; they show a setup status right away. */
export function needsPreparing(voice: string): boolean {
  return isLocal(voice) || voice.startsWith('kokoro:') || voice.startsWith('neutts:')
}

// ---------- speed and volume ----------

const PANEL_RATES = new Set(['-25%', '+0%', '+32%', '+50%', '+64%', '+100%'])

/** Speed presets for the bar popup; a saved rate from the longer Settings list stays visible. */
export function speedOptions(rate: string): Option[] {
  return RATES.filter((r) => PANEL_RATES.has(r.value) || r.value === rate)
}

export function speedLabel(rate: string): string {
  return RATES.find((r) => r.value === rate)?.label ?? '1x'
}

export function volumeIcon(volume: number): 'volume-x' | 'volume-1' | 'volume-2' {
  if (volume <= 0) return 'volume-x'
  return volume < 50 ? 'volume-1' : 'volume-2'
}

// ---------- player ----------

export type PlayerState = 'idle' | 'preparing' | 'setup' | 'playing' | 'paused'

export type PlayerView = {
  state: PlayerState
  /** Workspace of what is read (or ready to read); the bar truncates it. */
  title: string
  /** A status word only when it is not the normal state: Paused, Preparing, Setting up voice, an error. */
  status: string
  /** Full description for screen readers, with the sentence position. */
  description: string
  /** 0 to 1, or null when unknown. */
  progress: number | null
  canPrevious: boolean
  canNext: boolean
  canStop: boolean
}

/** The local "a read was asked for" flag, shown before the worker's first update arrives. */
export type Pending = { entry: string | null } | null

export function isPreparing(activity: Activity, pending: Pending): boolean {
  return activity.playback.phase === 'loading' || activity.requested !== null || (pending !== null && activity.playback.phase !== 'playing')
}

function setupBusy(setup: SetupStatus): boolean {
  return setup.phase === 'installing' || setup.phase === 'downloading'
}

/** A friendly agent name for a reply's source, or null when it is not an agent we know. */
export function agentName(source: string | undefined | null): string | null {
  const s = (source ?? '').toLowerCase()
  if (!s) return null
  if (s.includes('claude')) return 'Claude Code'
  if (s.includes('codex')) return 'Codex'
  if (s.includes('opencode')) return 'OpenCode'
  if (s.includes('antigravity') || s === 'agy') return 'Antigravity'
  if (s === 'orca' || s.includes('orca-chat') || s.includes('orca chat')) return 'Orca chat'
  return null
}

/**
 * What is being read, for the listener: the entry's workspace, the label given to speakText, a
 * friendly agent name, else what kind of text it is. Never the plugin's own name.
 */
export function playbackTitle(playback: PlaybackStatus, history: readonly HistoryEntry[]): string {
  const entry = playback.entry ? history.find((e) => e.id === playback.entry) : undefined
  if (entry?.workspace) return entry.workspace
  if (playback.label) return playback.label
  if (entry?.role === 'user') return 'My prompt'
  const source = (playback.source ?? '').toLowerCase()
  if (source.includes('select')) return 'Selected text'
  if (source.includes('test')) return 'Voice sample'
  return agentName(entry?.source) ?? agentName(playback.source) ?? 'Agent reply'
}

export function sentencePosition(playback: PlaybackStatus): string {
  const at = playback.sentence ?? 1
  const total = playback.sentences ?? null
  return total ? `${at} of ${playback.estimated ? 'about ' : ''}${total}` : `${at}`
}

export function playerView(activity: Activity, history: readonly HistoryEntry[], config: Config, pending: Pending): PlayerView {
  const playback = activity.playback
  const last = history.find((e) => e.role === 'assistant')
  if (playback.phase === 'playing') {
    const total = playback.sentences ?? null
    const at = playback.sentence ?? 1
    const title = playbackTitle(playback, history)
    return {
      state: playback.paused ? 'paused' : 'playing',
      title,
      status: playback.paused ? 'Paused' : '',
      description: `${playback.paused ? 'Paused' : 'Reading'} ${title}, sentence ${sentencePosition(playback)}`,
      progress: total ? Math.min(1, Math.max(0, (at - 1) / total)) : null,
      canPrevious: true,
      canNext: !!playback.estimated || !total || at < total ,
      canStop: true
    }
  }
  if (isPreparing(activity, pending)) {
    const waiting = setupBusy(activity.setup)
    const asked = pending?.entry ?? activity.requested?.entry ?? playback.entry ?? null
    const entry = asked ? history.find((e) => e.id === asked) : undefined
    const title = playback.phase === 'loading' && (playback.entry || playback.label)
      ? playbackTitle(playback, history)
      : entry?.workspace ?? ''
    return {
      state: waiting ? 'setup' : 'preparing',
      title,
      status: waiting ? 'Setting up voice' : 'Preparing',
      description: waiting ? `Waiting for voice setup before reading ${title}` : `Preparing to read ${title}`,
      progress: null,
      canPrevious: false,
      canNext: false,
      canStop: true
    }
  }
  const failed = activity.setup.phase === 'error' && activity.setup.voice === config.voice
  return {
    state: 'idle',
    title: last ? last.workspace ?? agentName(last.source) ?? 'Agent reply' : '',
    status: failed ? 'Voice setup failed' : last ? '' : 'Nothing to read yet',
    description: last
      ? `Latest reply from ${last.workspace ?? 'an agent'} ready to read, auto-read ${config.enabled ? 'on' : 'off'}`
      : 'Nothing to read yet',
    progress: null,
    canPrevious: false,
    canNext: false,
    canStop: false
  }
}

// ---------- transcript ----------

export type TranscriptView =
  | {
      /** One look for the latest saved reply and for what is being read: sentence rows. */
      mode: 'lines'
      /** "Latest saved reply", "Now reading", "Paused" or "Getting ready". */
      label: string
      /** Workspace and relative time of the entry, else what is being read. */
      meta: string
      lines: string[]
      /** True while these lines are the ones playing: clicks seek instead of starting a read. */
      reading: boolean
      /** Zero-based line being read, or null when idle. */
      current: number | null
      /** Real word timing only; null means show the sentence cue alone. */
      word: { start: number; end: number } | null
      pid: number | null
      entry: HistoryEntry | null
    }
  | { mode: 'preview'; label: string; meta: string; text: string }
  | { mode: 'empty'; text: string }

/** A displayed agent reply can be opened from the transcript header. */
export function openableReply(transcript: TranscriptView): HistoryEntry | null {
  if (transcript.mode !== 'lines') return null
  const entry = transcript.entry
  return entry?.role === 'assistant' ? entry : null
}

/**
 * Sentence rows for a saved reply when the worker has not given its own: paragraphs and lines
 * first, then a break after . ! ? or an ellipsis that is followed by a space.
 */
export function splitSentences(text: string): string[] {
  return plainText(text)
    .split(/\n+/)
    .flatMap((paragraph) => paragraph.replace(/\s+/g, ' ').trim().split(/(?<=[.!?\u2026]["'\u201d\u2019)\]]*)\s+/))
    .map((line) => line.trim())
    .filter(Boolean)
}

/** Markdown markers a person would not read aloud: emphasis, code ticks, headings, bullets, link targets. */
export function plainText(text: string): string {
  return text
    .replace(/```[^\n]*\n?/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^[ \t]*(#{1,6}|[-*+]|\d+[.)])[ \t]+/gm, '')
}

export function entryMeta(entry: HistoryEntry | null | undefined, now: number): string {
  if (!entry) return ''
  return [entry.workspace, entry.timestamp ? relativeTime(entry.timestamp, now) : ''].filter(Boolean).join(' \u00b7 ')
}

/** Character range of word `index` among `line`'s whitespace-separated words. */
export function wordRange(line: string, index: number | undefined): { start: number; end: number } | null {
  if (index === undefined || !Number.isInteger(index) || index < 0) return null
  const re = /\S+/g
  let match: RegExpExecArray | null
  let i = 0
  while ((match = re.exec(line))) {
    if (i === index) return { start: match.index, end: match.index + match[0].length }
    i++
  }
  return null
}

export function transcriptView(
  activity: Activity,
  history: readonly HistoryEntry[],
  config: Config,
  pending: Pending,
  now = Date.now(),
  known: Readonly<Record<string, readonly string[]>> = {}
): TranscriptView {
  const playback = activity.playback
  if (playback.phase === 'playing' && playback.lines?.length) {
    const current = Math.min(Math.max((playback.sentence ?? 1) - 1, 0), playback.lines.length - 1)
    const entry = playback.entry ? history.find((e) => e.id === playback.entry) ?? null : null
    return {
      mode: 'lines',
      // The title alone: Paused already shows on the player bar.
      label: playbackTitle(playback, history),
      meta: entry?.timestamp ? relativeTime(entry.timestamp, now) : '',
      lines: playback.lines,
      reading: true,
      current,
      word: wordRange(playback.lines[current], playback.wordIndex),
      pid: playback.pid ?? null,
      entry
    }
  }
  const preparing = isPreparing(activity, pending)
  const last = history.find((e) => e.role === 'assistant')
  // The latest reply stays on screen while a read of it gets ready, so nothing jumps.
  const asked = pending?.entry ?? activity.requested?.entry ?? playback.entry ?? null
  if (last && config.recordHistory && (!preparing || asked === last.id)) {
    const lines = known[last.id]?.length ? [...known[last.id]] : splitSentences(last.text)
    return {
      mode: 'lines',
      label: preparing ? 'Getting ready' : 'Latest saved reply',
      meta: entryMeta(last, now),
      lines,
      reading: false,
      current: null,
      word: null,
      pid: null,
      entry: last
    }
  }
  if ((playback.phase === 'playing' || playback.phase === 'loading') && playback.preview) {
    return { mode: 'preview', label: playbackTitle(playback, history), meta: '', text: playback.preview }
  }
  if (preparing) return { mode: 'empty', text: 'Preparing speech\u2026' }
  return {
    mode: 'empty',
    text: config.recordHistory
      ? 'New agent replies appear here.'
      : 'Turn on Save history to see new replies here, or use the buttons above.'
  }
}

/** What a click on row `index` (zero based) of an idle transcript asks the worker for. */
export type StartRead =
  | { kind: 'entry'; id: string; startSentence?: number }
  | { kind: 'text'; text: string; label: string }

export function startFrom(entry: HistoryEntry, lines: readonly string[], index: number, workerLines: boolean): StartRead {
  if (index <= 0) return { kind: 'entry', id: entry.id }
  // The worker's own rows can start mid-reply; a local split can only read the rest as text.
  if (workerLines) return { kind: 'entry', id: entry.id, startSentence: index + 1 }
  return { kind: 'text', text: lines.slice(index).join(' '), label: entry.workspace ?? 'Agent reply' }
}

// ---------- autoscroll ----------

export type Box = { top: number; bottom: number }

/**
 * Whether to scroll the current sentence into view: only when following and it is not fully
 * visible inside the transcript's own scroll area (a small margin counts as hidden).
 */
export function shouldScroll(line: Box, viewport: Box, following: boolean, margin = 8): boolean {
  if (!following) return false
  return line.top < viewport.top + margin || line.bottom > viewport.bottom - margin
}

/** A scroll the panel did not cause (wheel, touch, keys, scrollbar) stops following. */
export function isUserScroll(lastProgrammatic: number, now: number, settleMs = 900): boolean {
  return now - lastProgrammatic > settleMs
}

// ---------- history ----------

export type EntryState = 'preparing' | 'playing' | 'paused' | 'idle'

export function entryState(entry: HistoryEntry, activity: Activity, pending: Pending): EntryState {
  const playback = activity.playback
  const asked = activity.requested?.entry === entry.id || pending?.entry === entry.id
  if (playback.entry === entry.id && playback.phase === 'playing') return playback.paused ? 'paused' : 'playing'
  if (playback.entry === entry.id && playback.phase === 'loading') return 'preparing'
  if (asked && playback.entry !== entry.id) return 'preparing'
  return 'idle'
}

export function historyView(entries: readonly HistoryEntry[], view: ViewPrefs, recordHistory: boolean) {
  const workspaces = [...new Set(entries.map((e) => e.workspace).filter((w): w is string => !!w))].sort()
  const workspace = view.workspace === 'all' || workspaces.includes(view.workspace) ? view.workspace : 'all'
  const shown = entries.filter((e) => (view.who === 'all' || e.role === view.who) && (workspace === 'all' || e.workspace === workspace))
  const empty = entries.length === 0
    ? recordHistory ? 'History starts with the first agent reply.' : 'Turn on Save history to keep new messages.'
    : shown.length === 0 ? 'No messages match these filters.' : null
  return { workspaces, workspace, shown, empty }
}

export function relativeTime(at: number, now: number): string {
  const seconds = Math.round((now - at) / 1000)
  if (seconds < 45) return 'just now'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  const days = Math.round(hours / 24)
  if (days === 1) return 'yesterday'
  if (days < 7) return `${days} days ago`
  return new Date(at).toLocaleDateString()
}

export function previewText(text: string, max = 180): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length > max ? `${compact.slice(0, max - 3)}…` : compact
}

// ---------- setup ----------

export type SetupView = { kind: 'busy' | 'progress' | 'error'; text: string; percent?: number } | null

export function setupView(setup: SetupStatus, voice: string, preparing: string | null, extras: readonly Extra[] = []): SetupView {
  const target = setup.voice ?? voice
  const kokoro = target.startsWith('kokoro:')
  const neutts = target.startsWith('neutts:')
  const name = kokoro ? 'Kokoro' : neutts ? 'NeuTTS' : voiceName(target, extras)
  if (setup.phase === 'installing') return { kind: 'busy', text: kokoro ? 'Installing Kokoro…' : neutts ? 'Installing NeuTTS…' : 'Installing Piper…' }
  if (setup.phase === 'downloading') {
    const percent = Math.round((setup.progress ?? 0) * 100)
    return { kind: 'progress', text: `Downloading ${name}… ${percent}%`, percent }
  }
  if (setup.phase === 'error' && setup.voice === voice) return { kind: 'error', text: setup.message ?? `Could not set up ${name}.` }
  if (preparing && preparing === voice) return { kind: 'busy', text: `Preparing ${voiceName(voice, extras)}…` }
  return null
}

// ---------- quiet mode ----------

/** Quiet mode has no end time. */
export const QUIET_ALWAYS = -1

export function isQuiet(until: number | undefined, now: number): boolean {
  return until === QUIET_ALWAYS || (until ?? 0) > now
}

/** "Quiet until 15:30", or null when quiet mode is off. */
export function quietLabel(until: number | undefined, now: number): string | null {
  if (!isQuiet(until, now)) return null
  if (until === QUIET_ALWAYS) return 'Quiet until you turn it off'
  const end = new Date(until!)
  return `Quiet until ${String(end.getHours()).padStart(2, '0')}:${String(end.getMinutes()).padStart(2, '0')}`
}

export type QuietOption = { mode: QuietMode; label: string }

/** The moon menu; turning quiet mode off comes first while it is on. */
export function quietOptions(quiet: boolean): QuietOption[] {
  return [
    ...(quiet ? [{ mode: 'off' as const, label: 'Turn off quiet mode' }] : []),
    { mode: '30', label: 'For 30 minutes' },
    { mode: '60', label: 'For 1 hour' },
    { mode: 'on', label: 'Until I turn it off' }
  ]
}

// ---------- easter egg ----------

/** A random verse for the cross button, never the same one twice in a row. */
export function verseRequest(rand: () => number, last?: string): { text: string; label: string } {
  const verse = pickVerse(rand, last)
  return { text: verseSpeech(verse), label: verse.ref }
}

// ---------- up next ----------

export type QueueRow = { id: string; title: string; preview: string; held: boolean }

/**
 * Replies waiting after the current read, oldest first; empty when nothing waits. `ready` leaves out
 * held replies, which Skip never starts.
 */
export function queueView(activity: Activity): { count: number; ready: number; rows: QueueRow[] } {
  const raw = activity.playback.queue
  const list: QueuedReply[] = Array.isArray(raw) ? raw.filter((q) => q && typeof q.id === 'string') : []
  const count = Math.max(list.length, typeof activity.playback.queued === 'number' ? activity.playback.queued : 0)
  return {
    count,
    ready: count - list.filter((q) => q.held === true).length,
    rows: list.map((q) => ({
      id: q.id,
      title: q.workspace || agentName(q.agent) || 'Agent reply',
      preview: previewText(q.preview ?? '', 90),
      held: q.held === true
    }))
  }
}

/** "3" up to 9, then "9+", for the badge on the Skip button. */
export function badgeText(count: number): string {
  return count > 9 ? '9+' : String(count)
}
