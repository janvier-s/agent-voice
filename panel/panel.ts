/**
 * AgentVoice sidebar panel (HTML frame). Talks to the worker through `orca.plugin.request`
 * (voice.* handlers) and follows what it publishes in plugin storage (activity and history).
 * The view logic lives in ../src/panel-model.ts, which has tests.
 */
import { ACTIVITY_KEY, HISTORY_KEY, type Activity, type ElevenLabsCatalog, type ElevenLabsModel, type HistoryEntry, type QuietMode, type SpeakResult } from '../src/protocol.ts'
import * as M from '../src/panel-model.ts'
import * as P from '../src/panel-progress.ts'
import * as K from '../src/panel-keys.ts'
import * as W from '../src/workspace-voices.ts'
import type { JsonValue } from 'orca/host'
import { drawIcons, iconSvg, setIcon } from './icons.ts'
import { ELEVENLABS_PREFIX, isElevenLabs } from '../src/voices.ts'
import { BUILTIN_ELEVENLABS_MODELS, ELEVENLABS_MODELS_KEY, elevenLabsLanguageLabel, elevenLabsLanguages, elevenLabsVoiceMatches, parseElevenLabsModels } from '../src/elevenlabs-models.ts'
import { createLanguageList, type LanguageList } from './language-list.ts'

// ---------- state ----------

let config: M.Config = M.DEFAULTS
let view: M.ViewPrefs = M.VIEW_DEFAULTS
let activity: Activity = M.EMPTY_ACTIVITY
let history: HistoryEntry[] = []
let pending: M.Pending = null
/** Language list last picked here; a multilingual voice appears in two lists. */
let languagePick: string | null = null
/** A voice picked here whose setup has not reported yet (shown before the worker's update). */
let localPreparing: string | null = null
let testing = false
let browsingElevenLabs = false
let catalog: ElevenLabsCatalog | null = null
let loadingCatalog = false
let models: ElevenLabsModel[] = []
let modelError = ''
let modelsLoaded = false
let cleanup: { phase: 'idle' | 'confirm' | 'running' | 'done' | 'error'; message?: string } = { phase: 'idle' }
const POPS = ['speed', 'volume', 'voice', 'quiet'] as const
type Pop = (typeof POPS)[number]
let popover: Pop | null = null
let lastVerse: string | undefined

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const extras = (): M.Extra[] => [
  ...(activity.extraVoices ?? []),
  ...(catalog?.voices ?? []).map((voice) => ({ ...voice, engine: 'elevenlabs' as const }))
]

async function fetchElevenLabsModels() {
  try {
    const result = await orca.plugin.request('voice.elevenLabsModels', undefined, { timeoutMs: 23_000 })
    if (!result.ok) return { models, error: result.message }
    const updated = parseElevenLabsModels(await orca.storage.get(ELEVENLABS_MODELS_KEY))
    if (updated.length) return { models: updated, error: '' }
  } catch {
    // Keep the last usable model list when the request or storage read fails.
  }
  return { models, error: 'Could not refresh ElevenLabs models. Try again.' }
}

async function refreshElevenLabs(mode: 'auto' | 'manual' = 'auto'): Promise<void> {
  if (!modelsLoaded || loadingCatalog) return
  loadingCatalog = true
  render()
  try {
    const refreshModels = mode === 'manual' || !models.some((model) => model.languages?.length)
    // Publish both results together so the current filters see a consistent pair of catalogs.
    const [voices, updated] = await Promise.all([
      load(() => orca.plugin.request('voice.elevenLabsVoices', undefined, { timeoutMs: 30_000 })),
      refreshModels ? fetchElevenLabsModels() : null
    ])
    if (updated) {
      models = updated.models
      modelError = updated.error
    }
    if (voices) catalog = voices
    else if (catalog?.voices.length) {
      catalog = { ...catalog, phase: 'stale', message: 'Could not refresh ElevenLabs voices. Showing saved voices.' }
    } else {
      catalog = { phase: 'error', credential: 'unknown', voices: [], message: 'Could not refresh ElevenLabs voices. Try again.' }
    }
    if (mode === 'manual' && !modelError && catalog.phase === 'ready') toast('ElevenLabs settings updated.')
  } finally {
    loadingCatalog = false
    render()
  }
}

function renderElevenLabsRefresh(button: HTMLButtonElement, status: HTMLElement): void {
  button.disabled = !modelsLoaded || loadingCatalog
  button.textContent = loadingCatalog ? 'Refreshing…' : 'Refresh settings'
  status.textContent = loadingCatalog ? '' : [modelError, catalog?.message].filter(Boolean).join(' ')
  status.hidden = !status.textContent
}

function selectedElevenLabsModel(): ElevenLabsModel {
  return models.find((model) => model.id === config.elevenLabsModel)
    ?? BUILTIN_ELEVENLABS_MODELS.find((model) => model.id === config.elevenLabsModel)
    ?? { id: config.elevenLabsModel, label: config.elevenLabsModel }
}

function remoteVoiceMatches(): Map<string, boolean> {
  return elevenLabsVoiceMatches(selectedElevenLabsModel(), view.elevenLabsLanguage, view.elevenLabsVerifiedOnly, catalog?.voices ?? [])
}

function missingElevenLabsVoice(id: string): boolean {
  return isElevenLabs(id) && (catalog?.phase === 'ready' || catalog?.phase === 'empty')
    && !catalog.voices.some((voice) => voice.id === id)
}
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ---------- toast ----------

let toastTimer: ReturnType<typeof setTimeout> | undefined
function toast(text: string | null, error = false): void {
  clearTimeout(toastTimer)
  const el = $('toast')
  if (!text) {
    el.hidden = true
    return
  }
  $('toast-text').textContent = text
  el.classList.toggle('error', error)
  el.setAttribute('role', error ? 'alert' : 'status')
  el.hidden = false
  if (!error) toastTimer = setTimeout(() => (el.hidden = true), 4000)
}
const showError = (text: string) => toast(text, true)

// ---------- worker calls ----------

function clearPending(): void {
  pending = null
  render()
}

async function speak(run: () => Promise<SpeakResult>, entry: string | null = null): Promise<void> {
  pending = { entry }
  toast(null)
  render()
  try {
    const answer = await run()
    if (answer?.ok === false) {
      pending = null
      showError(answer.message || 'Could not read the text.')
      render()
      return
    }
  } catch (error) {
    pending = null
    showError(`Could not read the text: ${errorText(error)}`)
    render()
    return
  }
  // The worker usually reports within a moment; never leave a spinner behind if it does not.
  const mine = pending
  setTimeout(() => {
    if (pending === mine && activity.playback.phase === 'idle' && !activity.requested) clearPending()
  }, 6000)
}

const speakLast = (role: 'user' | 'assistant') => speak(() => orca.plugin.request('voice.speakLast', { role }))
const speakEntry = (id: string) => speak(() => orca.plugin.request('voice.speakEntry', { id }), id)
const speakSelection = () => speak(() => orca.plugin.request('voice.speakSelection'))

function speakVerse(): Promise<void> {
  const verse = M.verseRequest(Math.random, lastVerse)
  lastVerse = verse.label
  return speak(() => orca.plugin.request('voice.speakText', verse))
}

type Simple = 'voice.pause' | 'voice.resume' | 'voice.previous' | 'voice.next' | 'voice.clearHistory'
async function command(name: Simple): Promise<void> {
  try {
    const answer = await orca.plugin.request(name)
    if (!answer.ok) showError(answer.message)
  } catch (error) {
    showError(`${name.slice(6)} failed: ${errorText(error)}`)
  }
}

async function stop(): Promise<void> {
  try {
    await orca.plugin.request('voice.stop')
    pending = null
    render()
  } catch (error) {
    showError(`Stop failed: ${errorText(error)}`)
  }
}

async function seek(pid: number, sentence: number): Promise<void> {
  try {
    const answer = await orca.plugin.request('voice.seek', { pid, sentence })
    if (!answer.ok) showError(answer.message)
  } catch (error) {
    showError(`Could not jump to sentence: ${errorText(error)}`)
  }
}

async function openAgent(id: string): Promise<void> {
  try {
    const result = await orca.plugin.request('voice.openEntry', { id })
    if (result.ok) toast(result.message)
    else showError(result.message)
  } catch (error) {
    showError(`Could not open the agent: ${errorText(error)}`)
  }
}

async function testVoice(): Promise<void> {
  testing = true
  pending = { entry: null }
  render()
  try {
    const answer = await orca.plugin.request('voice.test')
    if (answer.ok) toast(answer.message)
    else {
      pending = null
      showError(answer.message)
    }
  } catch (error) {
    pending = null
    showError(`Test failed: ${errorText(error)}`)
  }
  testing = false
  render()
}

async function prepareUninstall(): Promise<void> {
  if (cleanup.phase !== 'confirm') return
  cleanup = { phase: 'running' }
  render()
  try {
    const result = await orca.plugin.request('voice.prepareUninstall', { confirm: true })
    cleanup = { phase: result.ok ? 'done' : 'error', message: result.message }
  } catch (error) {
    cleanup = { phase: 'error', message: errorText(error) }
  }
  render()
}

async function setQuiet(mode: QuietMode): Promise<void> {
  openPopover(null)
  try {
    const answer = await orca.plugin.request('voice.quiet', { mode })
    if (mode !== 'off') pending = null
    toast(answer.message, !answer.ok)
  } catch (error) {
    showError(`Quiet mode failed: ${errorText(error)}`)
  }
  render()
}

async function setWorkspaceVoice(path: string, voice: string): Promise<void> {
  const failed = (message: string) => {
    redrawWorkspaceVoices() // back to the saved choice
    showError(message)
    render()
  }
  try {
    const answer = await orca.plugin.request('voice.setWorkspaceVoice', { path, voice })
    if (!answer.ok) failed(answer.message)
  } catch (error) {
    failed(`Could not save that voice: ${errorText(error)}`)
  }
}

function redrawWorkspaceVoices(): void {
  for (const slot of [...drawn.keys()]) if (slot.startsWith('ws-voice-')) drawn.delete(slot)
}

// ---------- settings and view ----------

async function reloadSettings(): Promise<void> {
  try {
    config = M.parseSettings((await orca.settings.get()) as Record<string, unknown>, config)
  } catch (error) {
    showError(`Could not load settings: ${errorText(error)}`)
  }
  render()
  if (isElevenLabs(config.voice) && !catalog) void refreshElevenLabs()
}

async function save(patch: Partial<M.Config>): Promise<void> {
  config = { ...config, ...patch }
  render()
  try {
    for (const [key, value] of Object.entries(patch)) await orca.settings.set(key, value as string | number | boolean)
  } catch (error) {
    await reloadSettings()
    showError(`Could not save setting: ${errorText(error)}`)
  }
}

function updateView(patch: Partial<M.ViewPrefs>): void {
  view = { ...view, ...patch }
  render()
  orca.storage.set(M.VIEW_KEY, view as unknown as JsonValue).catch((error) => showError(`Could not save: ${errorText(error)}`))
}

function pickVoice(voice: string): void {
  if (!voice) return
  browsingElevenLabs = false
  if (M.needsPreparing(voice)) {
    localPreparing = voice
    // Installed voices report nothing; never leave "Preparing" behind.
    setTimeout(() => { if (localPreparing === voice) { localPreparing = null; render() } }, 4000)
  }
  // A newly picked Edge voice shows its notice again, even if it was closed before.
  if (view.edgeNoticeClosedFor) updateView({ edgeNoticeClosedFor: null })
  void save({ voice })
}

// ---------- rendering helpers ----------

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<Record<string, string>> = {}, ...children: (Node | string | null)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined) continue
    if (key === 'class') node.className = value
    else if (key === 'text') node.textContent = value
    else node.setAttribute(key, value)
  }
  for (const child of children) if (child !== null) node.append(child)
  return node
}

function iconSpan(name: string): HTMLSpanElement {
  const span = el('span', { 'data-icon': name })
  setIcon(span, name)
  return span
}

/** Runs `draw` only when `sig` differs from the last call for `slot`. */
const drawn = new Map<string, string>()
function once(slot: string, sig: unknown, draw: () => void): void {
  const key = JSON.stringify(sig)
  if (drawn.get(slot) === key) return
  drawn.set(slot, key)
  draw()
}

function fillSelect(select: HTMLSelectElement, groups: M.OptionGroup[], value: string): void {
  const sig = JSON.stringify(groups)
  if (select.dataset.sig !== sig) {
    select.dataset.sig = sig
    select.replaceChildren(
      ...groups.map((g) => {
        const options = g.options.map((o) => el('option', { value: o.value, text: o.label }))
        if (!g.label) return options
        const group = el('optgroup', { label: g.label })
        group.append(...options)
        return [group]
      }).flat()
    )
  }
  if (select.value !== value) select.value = value
}

function setupNode(setup: M.SetupView): HTMLElement | null {
  if (!setup) return null
  const box = el('div', { class: `setup${setup.kind === 'error' ? ' error' : ''}`, role: setup.kind === 'error' ? 'alert' : 'status' })
  if (setup.kind === 'busy') box.append(el('span', { class: 'spinner', 'aria-hidden': 'true' }))
  box.append(el('span', { text: setup.text }))
  if (setup.kind === 'progress') {
    const meter = el('div', { class: 'meter', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(setup.percent ?? 0) })
    meter.append(el('div', { style: `width:${setup.percent ?? 0}%` }))
    box.append(meter)
  }
  return box
}

function currentSetup(): M.SetupView {
  return M.setupView(activity.setup, config.voice, activity.preparingVoice ?? localPreparing, extras())
}

// ---------- voice picker (Settings and the Voice popup) ----------

type Picker = {
  root: HTMLElement
  engine: HTMLSelectElement
  language: LanguageList
  voice: HTMLSelectElement
  test: HTMLButtonElement
  star: HTMLButtonElement
  favourites: HTMLElement
  setup: HTMLElement
  notice: HTMLElement | null
  cloud: HTMLElement
  credential: HTMLElement
  catalogStatus: HTMLElement
  filterStatus: HTMLElement
  refresh: HTMLButtonElement
  manual: HTMLFormElement
}

function selectField(id: string, label: string): { field: HTMLElement; select: HTMLSelectElement; wrap: HTMLElement } {
  const select = el('select', { id })
  const wrap = el('span', { class: 'select' }, select, iconSpan('chevron-down'))
  const field = el('div', { class: 'field' }, el('label', { for: id, text: label }), wrap)
  return { field, select, wrap }
}

function buildPicker(root: HTMLElement, prefix: string, withNotice: boolean, modelSettings?: HTMLElement): Picker {
  const engine = selectField(`${prefix}-engine`, 'Engine')
  const language = createLanguageList(`${prefix}-language`, 'Language', (code) => {
    languagePick = code
    const next = M.languageSwitch(code, config, extras())
    if (next) pickVoice(next)
    else render()
  })
  const voice = selectField(`${prefix}-voice-select`, 'Voice')
  const filterStatus = el('p', { class: 'hint', role: 'status', id: `${prefix}-voice-filter-status` })
  voice.select.setAttribute('aria-describedby', filterStatus.id)
  const test = el('button', { class: 'round-btn icon-fill', type: 'button', 'aria-label': 'Try this voice', title: 'Try this voice' }, iconSpan('play'))
  const star = el('button', { class: 'icon-btn star', type: 'button' }, iconSpan('star'))
  voice.field.replaceChildren(voice.field.firstChild!, el('div', { class: 'voice-row' }, voice.wrap, test, star), filterStatus)
  const favourites = el('div', { class: 'favourites', role: 'group', 'aria-label': 'Favourite voices' })
  const setup = el('div')
  let notice: HTMLElement | null = null
  const credential = el('span', { text: 'API key detected.' })
  const catalogStatus = el('p', { class: 'hint', role: 'status' })
  const refresh = el('button', { type: 'button', class: 'chip', title: 'Reload ElevenLabs models, languages and voices' })
  refresh.addEventListener('click', () => void refreshElevenLabs('manual'))
  const id = el('input', { id: `${prefix}-elevenlabs-id`, autocomplete: 'off', pattern: '[A-Za-z0-9_\\-]{1,128}', required: '' })
  const manual = el('form', { class: 'field' }, el('label', { for: id.id, text: 'ElevenLabs voice ID' }), id,
    el('button', { type: 'submit', class: 'chip', text: 'Use voice ID' }))
  manual.addEventListener('submit', (event) => {
    event.preventDefault()
    const value = id.value.trim()
    if (/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
      pickVoice(ELEVENLABS_PREFIX + value)
      id.value = ''
    }
  })
  const cloud = el('div', {}, el('div', { class: 'notice', role: 'note' },
    el('p', { text: 'Selecting an ElevenLabs voice sends the text you play or auto-read to ElevenLabs and may use credits.' })),
    el('div', { class: 'elevenlabs-refresh' }, credential, refresh), catalogStatus, manual)
  root.replaceChildren(engine.field, cloud, ...(modelSettings ? [modelSettings] : []), language.field, voice.field, favourites, setup)
  if (withNotice) {
    const close = el('button', { class: 'icon-btn small', type: 'button', 'aria-label': 'Hide this notice', title: 'Hide this notice' }, iconSpan('x'))
    close.addEventListener('click', () => updateView({ edgeNoticeClosedFor: config.voice }))
    notice = el('div', { class: 'notice', role: 'note' },
      el('p', { text: "Edge sends text to Microsoft's free online service. Playback may lag or cut out. Piper runs locally." }), close)
    root.append(notice)
  }

  engine.select.addEventListener('change', () => {
    const selected = engine.select.value as M.Engine
    if (selected === 'elevenlabs') {
      browsingElevenLabs = !isElevenLabs(config.voice)
      void refreshElevenLabs()
      render()
      return
    }
    if (browsingElevenLabs && selected === M.engineOf(config.voice, extras())) {
      browsingElevenLabs = false
      render()
      return
    }
    const picker = M.voicePicker(config, view, extras(), languagePick)
    const next = M.engineSwitch(selected, picker.language, extras())
    if (!next) return
    languagePick = next.language
    pickVoice(next.voice)
  })
  voice.select.addEventListener('change', () => pickVoice(voice.select.value))
  test.addEventListener('click', () => void testVoice())
  star.addEventListener('click', () => {
    const saved = view.favourites.includes(config.voice)
    updateView({ favourites: saved ? view.favourites.filter((v) => v !== config.voice) : [...view.favourites, config.voice] })
  })
  return { root, engine: engine.select, language, voice: voice.select, test, star, favourites, setup, notice, cloud, credential, catalogStatus, filterStatus, refresh, manual }
}

function renderPicker(p: Picker, slot: string): void {
  const picker = M.voicePicker(config, view, extras(), languagePick, browsingElevenLabs)
  fillSelect(p.engine, [{ label: null, options: picker.engines }], picker.engine)
  const remote = picker.engine === 'elevenlabs'
  p.language.field.hidden = remote
  p.language.update(picker.languages, picker.language)
  p.cloud.hidden = !remote
  p.credential.hidden = catalog?.credential !== 'present'
  renderElevenLabsRefresh(p.refresh, p.catalogStatus)
  const filtersActive = !!view.elevenLabsLanguage || view.elevenLabsVerifiedOnly
  p.manual.hidden = !catalog?.manual || filtersActive
  let excluded = false
  let quick = picker.quick
  let filterMessage = ''
  if (remote) {
    const matches = remoteVoiceMatches()
    const options = picker.voices.flatMap((group) => group.options).filter((option) => matches.has(option.value))
      .map((option) => matches.get(option.value) ? { ...option, label: `${option.label} · Verified` } : option)
    const hasMatches = options.length > 0
    const activeListed = catalog?.voices.some((voice) => voice.id === config.voice)
    const unavailable = missingElevenLabsVoice(config.voice)
    excluded = !browsingElevenLabs && !matches.has(config.voice)
      && (filtersActive || !!activeListed)
    const selectCurrent = !browsingElevenLabs && !excluded && !unavailable
    if (selectCurrent && !matches.has(config.voice)) {
      options.unshift({ value: config.voice, label: M.displayName(config.voice, extras()) })
    } else if (!selectCurrent) {
      options.unshift({ value: '', label: hasMatches ? 'Choose a voice' : 'No matching voices' })
    }
    fillSelect(p.voice, [{ label: null, options }], selectCurrent ? config.voice : '')
    p.voice.disabled = loadingCatalog || !hasMatches
    quick = quick.filter((option) => matches.has(option.value))
    if (!loadingCatalog && catalog?.voices.length && !hasMatches) {
      filterMessage = view.elevenLabsVerifiedOnly ? 'No voices verified for this model and language.'
        : 'No voices match this model and language.'
    }
    if (!loadingCatalog && !browsingElevenLabs && (unavailable || excluded)) {
      const current = M.displayName(config.voice, extras())
      filterMessage = [filterMessage, unavailable ? `Current voice ${current} is unavailable.`
        : `Current voice ${current} is outside these filters.`].filter(Boolean).join(' ')
    }
    if (catalog?.manual && filtersActive) filterMessage = 'Clear the language and verification filters to enter a voice ID.'
  } else {
    fillSelect(p.voice, picker.voices, config.voice)
    p.voice.disabled = false
  }
  p.filterStatus.textContent = filterMessage
  p.filterStatus.hidden = !filterMessage
  p.test.disabled = testing || browsingElevenLabs || excluded || missingElevenLabsVoice(config.voice)
  p.star.disabled = browsingElevenLabs
  p.star.setAttribute('aria-pressed', String(picker.favourite))
  const starLabel = picker.favourite ? 'Remove favourite' : 'Add favourite'
  p.star.setAttribute('aria-label', starLabel)
  p.star.title = starLabel
  once(`${slot}:favourites`, [quick, config.voice, catalog?.phase], () => {
    p.favourites.hidden = quick.length === 0
    p.favourites.replaceChildren(
      ...quick.map((q) => {
        const chip = el('button', { class: 'chip', type: 'button', 'aria-pressed': String(q.value === config.voice), title: q.label }, iconSpan('star'), el('span', { text: q.label }))
        chip.disabled = missingElevenLabsVoice(q.value) && q.value !== config.voice
        chip.addEventListener('click', () => pickVoice(q.value))
        return chip
      })
    )
  })
  const setup = currentSetup()
  once(`${slot}:setup`, setup, () => p.setup.replaceChildren(...[setupNode(setup)].filter((n): n is HTMLElement => !!n)))
  if (p.notice) p.notice.hidden = !picker.edgeNotice
}

// ---------- pages ----------

function setPage(page: M.Page, focus = false): void {
  if (page !== 'settings' && cleanup.phase === 'confirm') cleanup = { phase: 'idle' }
  const changed = view.page !== page
  updateView({ page })
  if (changed) {
    const section = $(`page-${page}`)
    section.classList.remove('enter')
    void section.offsetWidth
    section.classList.add('enter')
    if (page === 'player') requestAnimationFrame(() => scrollToCurrent(false, true))
  }
  if (focus) $(`tab-${page}`).focus()
}

function renderTabs(): void {
  for (const page of ['player', 'history', 'settings'] as const) {
    const tab = $(`tab-${page}`)
    const selected = view.page === page
    tab.setAttribute('aria-selected', String(selected))
    tab.tabIndex = selected ? 0 : -1
    $(`page-${page}`).hidden = !selected
  }
}

function renderHeader(): void {
  $<HTMLInputElement>('auto-read').checked = config.enabled
  setIcon($('autoread-icon'), config.enabled ? 'volume-2' : 'volume-x')
  const quiet = M.quietLabel(activity.quietUntil, Date.now())
  const button = $('quiet-btn')
  button.classList.toggle('on', !!quiet)
  button.title = quiet ?? 'Quiet mode for calls'
  button.setAttribute('aria-label', quiet ? `Quiet mode. ${quiet}` : 'Quiet mode for calls')
  $('quiet-title').textContent = quiet ?? 'Quiet mode for calls'
  once('quiet', !!quiet, () => {
    $('quiet-list').replaceChildren(
      ...M.quietOptions(!!quiet).map((o, i) => {
        const item = el('button', { class: 'pop-option', type: 'button', role: 'menuitem', tabindex: i === 0 ? '0' : '-1' }, el('span', { text: o.label }))
        item.addEventListener('click', () => void setQuiet(o.mode))
        return item
      })
    )
  })
}

// ---------- player bar ----------

function renderPlayer(): void {
  const p = M.playerView(activity, history, config, pending)
  const play = $<HTMLButtonElement>('play')
  const playing = p.state === 'playing'
  const busy = p.state === 'preparing' || p.state === 'setup'
  setIcon(play, playing ? 'pause-solid' : 'play-solid')
  play.classList.toggle('busy', busy)
  play.disabled = busy || (p.state === 'idle' && !history.some((e) => e.role === 'assistant'))
  const label = playing ? 'Pause' : p.state === 'paused' ? 'Resume' : busy ? 'Preparing' : 'Read latest reply'
  play.setAttribute('aria-label', label)
  play.title = K.withShortcut(label, busy ? null : 'Space', busy ? null : chord('agent-voice.play-pause'))
  $('now-title').textContent = p.title
  playerStatus = p.status
  playerDescription = p.description
  $('player').classList.toggle('indeterminate', busy)
  anchor = P.nextAnchor(anchor, activity.playback, P.speedOf(config.rate), performance.now(), Date.now())
  paintProgress()
  once('tooltips', platform(), drawTooltips)
  renderQueue()
  $<HTMLButtonElement>('prev').disabled = !p.canPrevious
  $<HTMLButtonElement>('next').disabled = !p.canNext
  $<HTMLButtonElement>('stop').disabled = !p.canStop

  const speed = M.speedLabel(config.rate)
  const speedBtn = $('speed-btn')
  speedBtn.setAttribute('aria-label', `Speed ${speed}`)
  speedBtn.title = `Speed ${speed}`
  const volumeBtn = $('volume-btn')
  volumeBtn.setAttribute('aria-label', `Volume ${config.volume}%`)
  volumeBtn.title = `Volume ${config.volume}%`
  setIcon($('volume-icon'), M.volumeIcon(config.volume))
  for (const name of POPS) {
    $(`${name}-btn`).setAttribute('aria-expanded', String(popover === name))
    $(`${name}-pop`).hidden = popover !== name
  }
  if (popover === 'speed') renderSpeed()
  if (popover === 'volume') renderVolume()
  if (popover === 'voice') renderPicker(popPicker, 'pop')
}

// ---------- smooth progress ----------

let anchor: P.Anchor = P.NO_ANCHOR
let progressFrame = 0
let progressTimer: ReturnType<typeof setTimeout> | undefined
/** Status word for the bar's second line, empty in the normal state. */
let playerStatus = ''
let playerDescription = ''

/** Draws the bar now and keeps it moving between worker updates while playing. */
function paintProgress(): void {
  cancelAnimationFrame(progressFrame)
  clearTimeout(progressTimer)
  progressFrame = 0
  const bar = $('progress-bar')
  const wall = Date.now()
  const value = P.overallProgress(anchor, performance.now(), wall)
  const time = P.timeText(anchor, wall)
  const elapsed = P.elapsedOf(anchor, wall)
  if (elapsed !== null) anchor.shownElapsed = elapsed
  // Second line: a status word when something is not normal, else the real time, else nothing.
  const line = playerStatus || time?.text || ''
  const status = $('now-status')
  if (status.textContent !== line) status.textContent = line
  status.hidden = !line
  const progress = $('progress')
  const text = [playerDescription, time?.spoken].filter(Boolean).join(', ')
  if (progress.getAttribute('aria-valuetext') !== text) progress.setAttribute('aria-valuetext', text)
  if (value === null) {
    bar.style.setProperty('--p', '0')
    progress.removeAttribute('aria-valuenow')
    return
  }
  anchor.shown = value
  bar.style.setProperty('--p', value.toFixed(4))
  const percent = String(Math.round(value * 100))
  if (progress.getAttribute('aria-valuenow') !== percent) progress.setAttribute('aria-valuenow', percent)
  if (anchor.paused || activity.playback.phase !== 'playing') return
  // Reduced motion: a quiet step once a second instead of continuous movement.
  if (reducedMotion()) progressTimer = setTimeout(paintProgress, 1000)
  else progressFrame = requestAnimationFrame(paintProgress)
}

function onPlay(): void {
  const p = M.playerView(activity, history, config, pending)
  if (p.state === 'playing') void command('voice.pause')
  else if (p.state === 'paused') void command('voice.resume')
  else if (p.state === 'idle') {
    const latest = history.find((e) => e.role === 'assistant')
    if (latest) void speakEntry(latest.id)
    else void speakLast('assistant')
  }
}

// ---------- popovers ----------

function openPopover(name: Pop | null, focusInside = true): void {
  const previous = popover
  popover = name
  renderPlayer()
  if (name && focusInside) {
    const pop = $(`${name}-pop`)
    const target = pop.querySelector<HTMLElement>('[aria-checked="true"]') ?? pop.querySelector<HTMLElement>('input, select, button')
    target?.focus()
  } else if (!name && previous) {
    $(`${previous}-btn`).focus()
  }
}

function renderSpeed(): void {
  const options = M.speedOptions(config.rate)
  once('speed', [options, config.rate], () => {
    $('speed-list').replaceChildren(
      ...options.map((o) => {
        const selected = o.value === config.rate
        const option = el('button', { class: 'pop-option', type: 'button', role: 'radio', 'aria-checked': String(selected), tabindex: selected ? '0' : '-1' }, el('span', { text: o.label === '1x' ? 'Normal' : o.label }))
        if (selected) option.append(iconSpan('check'))
        option.addEventListener('click', () => {
          void save({ rate: o.value })
          openPopover(null)
        })
        return option
      })
    )
  })
}

function renderVolume(): void {
  const slider = $<HTMLInputElement>('volume')
  if (document.activeElement !== slider) slider.value = String(config.volume)
  paintVolume(Number(slider.value))
}

function paintVolume(volume: number): void {
  const slider = $<HTMLInputElement>('volume')
  slider.style.setProperty('--fill', `${volume}%`)
  $('volume-out').textContent = `${volume}%`
  const mute = $('mute')
  const muted = volume === 0
  mute.setAttribute('aria-pressed', String(muted))
  mute.setAttribute('aria-label', muted ? 'Unmute' : 'Mute')
  mute.title = muted ? 'Unmute' : 'Mute'
  setIcon($('mute-icon'), M.volumeIcon(volume))
  setIcon($('volume-icon'), M.volumeIcon(volume))
}

// ---------- transcript ----------

const transcript = () => $('transcript')
let transcriptKey = ''
let readingPid: number | null = null
let following = true
let lastProgrammatic = 0
let currentLine = -1
/** The transcript as last drawn; clicks and the scroll logic read it. */
let shown: M.TranscriptView = { mode: 'empty', text: '' }
const isReading = () => shown.mode === 'lines' && shown.reading
const highlights = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights
const HighlightCtor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight

/** Sentence rows the worker gave for a history entry (`voice.transcript`), so idle rows match reading. */
const workerLines: Record<string, string[]> = {}
let transcriptSupported: boolean | null = null
let askedLinesFor = ''

function ensureWorkerLines(entry: HistoryEntry): void {
  if (transcriptSupported === false) return
  const key = `${entry.id}:${config.readLinksAndIds}:${config.readTables}:${config.readTechnicalOutput}`
  if (askedLinesFor === key) return
  askedLinesFor = key
  orca.plugin.request('voice.transcript', { id: entry.id })
    .then((answer) => {
      const a = answer as { ok?: boolean; lines?: unknown } | null
      transcriptSupported = true
      if (a?.ok && Array.isArray(a.lines)) {
        workerLines[entry.id] = a.lines.filter((l): l is string => typeof l === 'string')
        render()
      }
    })
    .catch((error: { code?: string }) => {
      if (error?.code === 'unknown_method') transcriptSupported = false
      else askedLinesFor = ''
    })
}

function wordRect(): DOMRect | null {
  if (shown.mode !== 'lines' || !shown.word || shown.current === null) return null
  const range = wordRangeFor(shown.current, shown.word)
  return range ? range.getBoundingClientRect() : null
}

function wordRangeFor(index: number, word: { start: number; end: number }): Range | null {
  const text = transcript().querySelector(`[data-i="${index}"]`)?.firstChild
  if (!text || text.nodeType !== Node.TEXT_NODE) return null
  const length = text.textContent?.length ?? 0
  if (word.start >= length) return null
  const range = document.createRange()
  range.setStart(text, word.start)
  range.setEnd(text, Math.min(word.end, length))
  return range
}

function setWordHighlight(range: Range | null): void {
  if (!highlights || !HighlightCtor) return
  if (range) highlights.set('av-word', new HighlightCtor(range))
  else highlights.delete('av-word')
}

/** Centers the current sentence (or the heard word, in a sentence taller than the view). */
function scrollToCurrent(force: boolean, instant = false): void {
  if (!isReading() || view.page !== 'player') return
  const box = transcript()
  const line = box.querySelector<HTMLElement>(`[data-i="${currentLine}"]`)
  if (!line) return
  const viewport = box.getBoundingClientRect()
  if (viewport.height === 0) return
  let target: DOMRect = line.getBoundingClientRect()
  if (target.height > viewport.height * 0.8) target = wordRect() ?? target
  if (!force && !M.shouldScroll(target, viewport, following)) return
  const top = box.scrollTop + (target.top - viewport.top) - (viewport.height - target.height) / 2
  lastProgrammatic = Date.now()
  box.scrollTo({ top: Math.max(0, top), behavior: instant || reducedMotion() ? 'auto' : 'smooth' })
}

function stopFollowing(): void {
  if (!isReading() || !following) return
  following = false
  $('jump').hidden = false
}

/** A click or Enter on row `index`: seek while reading, else start reading the reply there. */
function activateLine(index: number): void {
  if (shown.mode !== 'lines') return
  if (shown.reading) {
    if (shown.pid) void seek(shown.pid, index + 1)
    return
  }
  const entry = shown.entry
  if (!entry) return
  const start = M.startFrom(entry, shown.lines, index, !!workerLines[entry.id]?.length)
  if (start.kind === 'text') {
    void speak(() => orca.plugin.request('voice.speakText', { text: start.text, label: start.label }), entry.id)
    return
  }
  const input = start.startSentence ? { id: start.id, startSentence: start.startSentence } : { id: start.id }
  void speak(() => orca.plugin.request('voice.speakEntry', input as { id: string }), entry.id)
}

function moveRowFocus(from: HTMLElement, step: number): void {
  const rows = [...transcript().querySelectorAll<HTMLElement>('.line')]
  const next = rows[Math.min(rows.length - 1, Math.max(0, rows.indexOf(from) + step))]
  if (!next || next === from) return
  from.tabIndex = -1
  next.tabIndex = 0
  next.focus({ preventScroll: false })
}

function renderTranscript(): void {
  const t = M.transcriptView(activity, history, config, pending, Date.now(), workerLines)
  shown = t
  const box = transcript()
  const title = $('transcript-title')
  const meta = $('transcript-meta')
  const openAgentButton = $<HTMLButtonElement>('open-agent')
  const playBtn = $<HTMLButtonElement>('transcript-play')

  if (t.mode !== 'lines') {
    setWordHighlight(null)
    readingPid = null
    currentLine = -1
    following = true
    $('jump').hidden = true
    openAgentButton.hidden = true
    playBtn.hidden = true
    title.textContent = t.mode === 'preview' ? t.label : 'Transcript'
    meta.textContent = t.mode === 'preview' ? t.meta : ''
    const key = `${t.mode}:${t.text}`
    if (key !== transcriptKey) {
      transcriptKey = key
      box.replaceChildren(el('p', { class: t.mode === 'preview' ? 'text' : 'placeholder', text: t.text }))
    }
    return
  }

  if (t.entry && !t.reading) ensureWorkerLines(t.entry)
  title.textContent = t.label
  meta.textContent = t.meta
  const entry = M.openableReply(t)
  openAgentButton.hidden = !entry
  openAgentButton.title = entry?.workspace ? `Open ${entry.workspace} in Orca` : 'Open this agent in Orca'
  openAgentButton.dataset.entry = entry?.id ?? ''

  // The same rows idle and while reading: rebuilt only when the sentences themselves change.
  const key = `l:${t.lines.join('\n')}`
  if (key !== transcriptKey) {
    transcriptKey = key
    currentLine = -1
    box.replaceChildren(
      ...t.lines.map((line, i) => {
        const p = el('p', { class: 'line', 'data-i': String(i), role: 'button', tabindex: i === 0 ? '0' : '-1', title: 'Read from here' })
        p.textContent = line
        return p
      })
    )
    if (!t.reading) box.scrollTop = 0
  }

  if (t.reading && t.pid !== readingPid) {
    readingPid = t.pid
    following = true
    lastProgrammatic = Date.now()
  }
  if (!t.reading) {
    readingPid = null
    following = true
  }

  const current = t.current ?? -1
  if (current !== currentLine) {
    const old = box.querySelector('.line.current')
    old?.classList.remove('current')
    old?.removeAttribute('aria-current')
    const line = box.querySelector<HTMLElement>(`[data-i="${current}"]`)
    if (line) {
      line.classList.add('current')
      line.setAttribute('aria-current', 'true')
      if (!box.contains(document.activeElement) || document.activeElement === box) {
        box.querySelector<HTMLElement>('.line[tabindex="0"]')?.setAttribute('tabindex', '-1')
        line.tabIndex = 0
      }
    }
    currentLine = current
  }
  setWordHighlight(t.word && t.current !== null ? wordRangeFor(t.current, t.word) : null)
  $('jump').hidden = !t.reading || following

  playBtn.hidden = t.reading || !t.entry
  if (!t.reading && t.entry) {
    const state = M.entryState(t.entry, activity, pending)
    playBtn.disabled = state === 'preparing'
    const look = state === 'preparing' ? 'spinner' : 'play'
    if (playBtn.dataset.drawn !== look) {
      playBtn.dataset.drawn = look
      playBtn.replaceChildren(look === 'spinner' ? el('span', { class: 'spinner', 'aria-hidden': 'true' }) : iconSvg('play'))
    }
    playBtn.classList.add('icon-fill')
    playBtn.setAttribute('aria-label', 'Read this reply')
    playBtn.title = 'Read this reply'
    playBtn.dataset.entry = t.entry.id
  }
  if (t.reading) requestAnimationFrame(() => scrollToCurrent(false))
}

function renderPlayerPage(): void {
  $('selection-hint').textContent = activity.platform === 'linux'
    ? 'Copy any text, then press Read selection. The current selection works without copying.'
    : 'Copy any text, then press Read selection.'
  const setup = currentSetup() ?? (activity.setup.phase === 'error'
    && activity.workspaceVoices?.some((row) => row.voice === activity.setup.voice)
    ? M.setupView(activity.setup, activity.setup.voice ?? '', null, extras()) : null)
  once('player-setup', setup, () => {
    const box = $('player-setup')
    const node = setupNode(setup)
    box.hidden = !node
    box.replaceChildren(...(node ? [...node.childNodes] : []))
    box.className = node?.className ?? 'setup'
  })
  renderTranscript()
}

// ---------- history ----------

function renderHistory(): void {
  $<HTMLInputElement>('record-history').checked = config.recordHistory
  $<HTMLButtonElement>('clear-history').disabled = history.length === 0
  const h = M.historyView(history, view, config.recordHistory)
  for (const button of $('who').querySelectorAll<HTMLButtonElement>('[data-who]')) {
    const checked = button.dataset.who === view.who
    button.setAttribute('aria-checked', String(checked))
    button.tabIndex = checked ? 0 : -1
  }
  fillSelect($<HTMLSelectElement>('workspace-filter'), [{ label: null, options: [{ value: 'all', label: 'All workspaces' }, ...h.workspaces.map((w) => ({ value: w, label: w }))] }], h.workspace)
  const empty = $('history-empty')
  empty.hidden = !h.empty
  empty.textContent = h.empty ?? ''
  const now = Date.now()
  const rows = h.shown.map((e) => ({ e, state: M.entryState(e, activity, pending), when: e.timestamp ? M.relativeTime(e.timestamp, now) : '' }))
  once('history', rows.map((r) => [r.e.id, r.e.text, r.e.workspace, r.e.source, r.state, r.when]), () => {
    $('history-list').replaceChildren(...rows.map(({ e, state, when }) => historyRow(e, state, when)))
  })
}

function historyRow(entry: HistoryEntry, state: M.EntryState, when: string): HTMLElement {
  const agent = entry.role === 'assistant'
  const who = el('span', { class: `who${agent ? ' agent' : ''}` }, iconSpan(agent ? 'bot' : 'user'), agent ? 'Agent' : 'Me')
  const head = el('div', { class: 'entry-head' }, who,
    entry.workspace ? el('span', { class: 'entry-ws', text: entry.workspace, title: entry.workspace }) : null,
    when ? el('span', { class: 'entry-time', text: when, title: entry.timestamp ? new Date(entry.timestamp).toLocaleString() : '' }) : null)
  const body = el('div', { class: 'entry-body' }, head,
    entry.source ? el('div', { class: 'entry-source', text: entry.source }) : null,
    el('p', { class: 'entry-text', text: M.previewText(entry.text, 280) }))
  const button = el('button', { class: `round-btn${state === 'playing' || state === 'paused' ? ' active' : ''}`, type: 'button' })
  if (state === 'preparing') {
    button.disabled = true
    button.append(el('span', { class: 'spinner', 'aria-hidden': 'true' }))
    button.setAttribute('aria-label', 'Preparing')
  } else {
    const label = state === 'playing' ? 'Pause message' : state === 'paused' ? 'Resume message' : 'Read message'
    button.classList.add('icon-fill')
    button.append(iconSpan(state === 'playing' ? 'pause' : 'play'))
    button.setAttribute('aria-label', label)
    button.title = label
    button.addEventListener('click', () => {
      if (state === 'playing') void command('voice.pause')
      else if (state === 'paused') void command('voice.resume')
      else void speakEntry(entry.id)
    })
  }
  return el('li', { class: `entry${state !== 'idle' ? ' reading' : ''}` }, body, button)
}

// ---------- settings ----------

// ---------- up next ----------

function renderQueue(): void {
  const q = M.queueView(activity)
  const skip = $<HTMLButtonElement>('skip')
  skip.hidden = q.ready === 0
  $('queue-badge').textContent = q.ready ? M.badgeText(q.ready) : ''
  const label = `Skip to the next reply, ${q.ready} waiting`
  skip.setAttribute('aria-label', label)
  skip.title = K.withShortcut('Skip to the next reply', chord('agent-voice.skip'))
  $('up-next').hidden = q.count === 0
  $('up-next-count').textContent = q.count ? String(q.count) : ''
  once('queue', q.rows, () => {
    $('up-next-list').replaceChildren(
      ...q.rows.map((row, i) => {
        const play = el('button', { class: 'round-btn icon-fill', type: 'button', title: 'Read now', 'aria-label': `Read now: ${row.title}` }, iconSpan('play'))
        play.addEventListener('click', () => {
          play.disabled = true
          void playQueued(row.id).finally(() => { play.disabled = false })
        })
        return el('li', {},
          el('span', { class: 'n', text: String(i + 1), 'aria-hidden': 'true' }),
          el('span', { class: 't', text: row.title, title: row.title }),
          el('span', { class: 'p', title: row.preview },
            row.held ? el('span', { class: 'held', text: 'Waiting for you' }) : null,
            row.preview || (row.held ? '' : 'Reply waiting')),
          play)
      })
    )
  })
}

async function playQueued(id: string): Promise<void> {
  try {
    const answer = await orca.plugin.request('voice.playQueued', { id })
    if (!answer.ok) showError(answer.message)
  } catch (error) {
    showError(`Read now failed: ${errorText(error)}`)
  }
}

async function queueCommand(name: 'voice.skip' | 'voice.clearQueue'): Promise<void> {
  try {
    const answer = await orca.plugin.request(name)
    if (!answer.ok) showError(answer.message)
  } catch (error) {
    showError(`${name === 'voice.skip' ? 'Skip' : 'Clear queue'} failed: ${errorText(error)}`)
  }
}

// ---------- keyboard ----------

function platform(): string {
  return activity.platform || (/Mac/i.test(navigator.platform) ? 'darwin' : 'other')
}

const chord = (command: string) => K.globalChord(command, platform())

/** Tooltips name the keys: panel keys and the global hotkey. */
function drawTooltips(): void {
  const tips: [string, string, (string | null)[]][] = [
    ['prev', 'Previous sentence', ['Left', chord('agent-voice.previous')]],
    ['next', 'Next sentence', ['Right', chord('agent-voice.next')]],
    ['stop', 'Stop', [chord('agent-voice.stop')]],
    ['last-reply', "Read the agent's last reply", [chord('agent-voice.read-last-reply')]],
    ['last-prompt', 'Read my last prompt', [chord('agent-voice.read-last-user')]],
    ['read-selection', 'Read the copied or selected text', [chord('agent-voice.speak-selection')]]
  ]
  for (const [id, label, keys] of tips) $(id).title = K.withShortcut(label, ...keys)
  document.querySelector<HTMLElement>('.autoread')!.title = K.withShortcut('Read new agent replies aloud as they arrive', chord('agent-voice.toggle'))
}

function renderShortcuts(): void {
  const row = (label: string, keys: string[]) =>
    el('div', { class: 'key-row' }, el('span', { text: label }), el('span', { class: 'keys' }, ...keys.map((k) => el('kbd', { text: k }))))
  $('shortcuts').replaceChildren(
    el('h3', { class: 'key-group', text: 'Anywhere in Orca' }),
    ...K.GLOBAL_SHORTCUTS.map((s) => row(s.label, [K.formatChord(s.key, platform())])),
    el('h3', { class: 'key-group', text: 'In this panel' }),
    ...K.PANEL_SHORTCUTS.map((s) => row(s.label, s.keys)),
    el('p', { class: 'hint', text: 'Esc pauses only while this panel has focus, so it never takes the key from terminals or editors.' })
  )
}

function targetKind(node: Element | null): K.Target {
  if (!node || node === document.body || node === document.documentElement) return 'other'
  const h = node as HTMLElement
  if (h.closest('.line')) return 'line'
  if (h.isContentEditable || h.tagName === 'TEXTAREA') return 'text'
  if (h.tagName === 'INPUT') {
    const type = (h as HTMLInputElement).type
    if (type === 'range') return 'slider'
    if (!['checkbox', 'radio', 'button', 'submit'].includes(type)) return 'text'
  }
  if (h.tagName === 'SELECT' || h.getAttribute('role') === 'combobox') return 'select'
  if (h.closest('[role="tablist"]')) return 'tablist'
  if (h.closest('[role="radiogroup"]')) return 'radiogroup'
  if (h.closest('[role="menu"]')) return 'menu'
  if (h.matches('button, input, a, [role="button"], [role="switch"], [role="tab"], [role="radio"]')) return 'button'
  return 'other'
}

function focusRow(step: 1 | -1): boolean {
  if (view.page !== 'player') return false
  const active = document.activeElement as HTMLElement | null
  const line = active?.closest<HTMLElement>('.line')
  stopFollowing()
  if (line) {
    moveRowFocus(line, step)
    return true
  }
  const box = transcript()
  const start = box.querySelector<HTMLElement>('.line.current') ?? box.querySelector<HTMLElement>('.line')
  if (!start) return false
  box.querySelector<HTMLElement>('.line[tabindex="0"]')?.setAttribute('tabindex', '-1')
  start.tabIndex = 0
  start.focus()
  return true
}

function onPanelKey(e: KeyboardEvent): void {
  const playback = activity.playback
  const action = K.panelAction(
    { key: e.key, meta: e.metaKey, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey },
    targetKind(document.activeElement),
    { popover: !!popover, playing: playback.phase === 'playing', paused: !!playback.paused, reading: isReading() }
  )
  if (!action || e.defaultPrevented || e.isComposing) return
  let handled = true
  switch (action) {
    case 'close-popover':
      openPopover(null)
      break
    case 'pause':
      void command('voice.pause')
      break
    case 'play-pause':
      onPlay()
      break
    case 'previous':
      void command('voice.previous')
      break
    case 'next':
      void command('voice.next')
      break
    case 'focus-next':
      handled = focusRow(1)
      break
    case 'focus-previous':
      handled = focusRow(-1)
      break
    case 'read-here': {
      const line = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('.line')
      if (line) activateLine(Number(line.dataset.i))
      else handled = false
      break
    }
  }
  if (handled) e.preventDefault()
}

function renderSettings(): void {
  renderPicker(settingsPicker, 'settings')
  const remote = browsingElevenLabs || isElevenLabs(config.voice)
    || (config.workspaceVoices && activity.workspaceVoices?.some((row) => isElevenLabs(row.voice)))
  $('elevenlabs-model-settings').hidden = !remote
  if (remote) {
    const options = (models.length ? models : BUILTIN_ELEVENLABS_MODELS)
      .map(({ id, label }) => ({ value: id, label }))
    if (!options.some(({ value }) => value === config.elevenLabsModel)) {
      options.unshift({ value: config.elevenLabsModel, label: `${config.elevenLabsModel} (saved)` })
    }
    fillSelect($<HTMLSelectElement>('elevenlabs-model'), [{ label: null, options }], config.elevenLabsModel)
    const languages = elevenLabsLanguages(selectedElevenLabsModel(), catalog?.voices ?? [])
      .map(({ id, label }) => ({ value: id, label }))
    const language = view.elevenLabsLanguage
    if (language && !languages.some(({ value }) => value === language)) {
      const label = elevenLabsLanguageLabel(language)
      languages.unshift({ value: language, label: `${label} (not listed for this model)` })
    }
    languages.unshift({ value: '', label: 'All languages' })
    fillSelect($<HTMLSelectElement>('elevenlabs-language'), [{ label: null, options: languages }], language)
    $<HTMLInputElement>('elevenlabs-verified').checked = view.elevenLabsVerifiedOnly
  }
  for (const input of document.querySelectorAll<HTMLInputElement>('[data-setting]')) {
    input.checked = config[input.dataset.setting as keyof M.Config] === true
  }
  const announce = M.announceSwitch(config)
  const announceInput = document.querySelector<HTMLInputElement>('[data-setting="announceWorkspace"]')!
  announceInput.checked = announce.checked
  announceInput.disabled = announce.disabled
  if ($('announce-hint').textContent !== announce.hint) $('announce-hint').textContent = announce.hint
  renderWorkspaceVoices()
  once('cleanup', cleanup, renderCleanup)
  once('shortcuts', platform(), renderShortcuts)
}

function renderWorkspaceVoices(): void {
  $('ws-voices-more').hidden = !config.workspaceVoices
  if (!config.workspaceVoices) return
  const picker = M.voicePicker(config, view, extras(), languagePick)
  const known = activity.workspaceVoices ?? []
  const matches = remoteVoiceMatches()
  const rows = W.workspaceRows(known, config.voice, picker.language, picker.quick, extras(), matches)
  for (const row of rows) {
    const selected = row.groups[0].options.find((option) => option.value === row.value)
    if (selected && missingElevenLabsVoice(row.value)) selected.label += ' (unavailable)'
    else if (selected && isElevenLabs(row.value) && !matches.has(row.value) && catalog?.voices.some((voice) => voice.id === row.value)) {
      selected.label += ' (outside filters)'
    }
  }
  $('ws-elevenlabs-notice').hidden = !catalog?.voices.length && !known.some((row) => isElevenLabs(row.voice))
  const refresh = $<HTMLButtonElement>('ws-elevenlabs-refresh')
  refresh.hidden = picker.engine === 'elevenlabs' || browsingElevenLabs || !known.length
  const status = $('ws-elevenlabs-status')
  renderElevenLabsRefresh(refresh, status)
  if (refresh.hidden) status.hidden = true
  $('ws-voices-empty').hidden = rows.length > 0
  const list = $('ws-voices')
  // The rows stay while a list is open or focused; only their options and choice are refreshed.
  once('ws-voices', rows.map((r) => [r.path, r.name]), () => {
    redrawWorkspaceVoices() // new selects start empty
    list.replaceChildren(...rows.map((row, i) => {
      const select = el('select', { id: `ws-voice-${i}` })
      select.addEventListener('change', () => void setWorkspaceVoice(row.path, select.value))
      return el('li', {}, el('label', { for: select.id, text: row.name, title: row.path }), el('span', { class: 'select' }, select, iconSpan('chevron-down')))
    }))
  })
  // A choice just made stays shown until the worker has saved it.
  const selects = list.querySelectorAll('select')
  rows.forEach((row, i) => once(`ws-voice-${i}`, [row], () => fillSelect(selects[i], row.groups, row.value)))
  // Download progress shows under Voice above; a failed workspace voice is named here.
  const voice = activity.setup.voice ?? ''
  const setup = activity.setup.phase === 'error' && voice !== config.voice && known.some((w) => w.voice === voice) ? M.setupView(activity.setup, voice, null, extras()) : null
  once('ws-voices:setup', setup, () => $('ws-voices-setup').replaceChildren(...[setupNode(setup)].filter((n): n is HTMLElement => !!n)))
}

function renderCleanup(): void {
  const box = $('cleanup')
  const wrap = el('div', { class: 'cleanup' })
  if (cleanup.phase === 'running') {
    wrap.append(el('div', { class: 'setup', role: 'status' }, el('span', { class: 'spinner', 'aria-hidden': 'true' }), el('span', { text: 'Preparing to uninstall…' })))
  } else if (cleanup.phase === 'confirm') {
    const cancel = el('button', { class: 'btn btn-small', type: 'button', text: 'Cancel' })
    const go = el('button', { class: 'btn btn-small btn-danger', type: 'button', text: 'Clean up' })
    cancel.addEventListener('click', () => { cleanup = { phase: 'idle' }; render() })
    go.addEventListener('click', () => void prepareUninstall())
    wrap.append(
      el('p', { class: 'warn', text: "Stop playback, turn off automatic readback and remove this installation's OpenCode integration? Orca removes downloads and history from its default folder when you uninstall." }),
      el('div', { class: 'buttons' }, cancel, go)
    )
    requestAnimationFrame(() => cancel.focus())
  } else {
    if (cleanup.message) wrap.append(el('p', { class: cleanup.phase === 'done' ? 'ok' : 'warn', text: cleanup.message }))
    if (cleanup.phase === 'done') wrap.append(el('p', { text: "Remove AgentVoice in Orca's plugin settings. Custom voice folders stay in place." }))
    const start = el('button', { class: 'btn btn-small', type: 'button', text: 'Clean up before uninstall' })
    start.addEventListener('click', () => { cleanup = { phase: 'confirm' }; render() })
    wrap.append(start)
  }
  box.replaceChildren(wrap)
}

// ---------- render loop ----------

let frame = 0
function render(): void {
  if (frame) return
  frame = requestAnimationFrame(() => {
    frame = 0
    renderHeader()
    renderTabs()
    renderPlayer()
    if (view.page === 'player') renderPlayerPage()
    if (view.page === 'history') renderHistory()
    if (view.page === 'settings') renderSettings()
  })
}

// ---------- wiring ----------

let settingsPicker: Picker
let popPicker: Picker

function bind(): void {
  drawIcons(document)
  $('ws-elevenlabs-refresh').addEventListener('click', () => void refreshElevenLabs('manual'))
  const model = $<HTMLSelectElement>('elevenlabs-model')
  model.addEventListener('change', () => void save({ elevenLabsModel: model.value }))
  const language = $<HTMLSelectElement>('elevenlabs-language')
  language.addEventListener('change', () => updateView({ elevenLabsLanguage: language.value }))
  const verified = $<HTMLInputElement>('elevenlabs-verified')
  verified.addEventListener('change', () => updateView({ elevenLabsVerifiedOnly: verified.checked }))
  settingsPicker = buildPicker($('settings-voice'), 'settings', true, $('elevenlabs-model-settings'))
  popPicker = buildPicker($('pop-voice'), 'pop', false)

  $<HTMLInputElement>('auto-read').addEventListener('change', (e) => void save({ enabled: (e.target as HTMLInputElement).checked }))
  $('last-reply').addEventListener('click', () => void speakLast('assistant'))
  $('last-prompt').addEventListener('click', () => void speakLast('user'))
  $('read-selection').addEventListener('click', () => void speakSelection())
  $('transcript-play').addEventListener('click', (e) => {
    const id = (e.currentTarget as HTMLElement).dataset.entry
    if (id) void speakEntry(id)
  })
  $('open-agent').addEventListener('click', (e) => {
    const id = (e.currentTarget as HTMLElement).dataset.entry
    if (id) void openAgent(id)
  })
  $('toast-close').addEventListener('click', () => toast(null))
  $('verse').addEventListener('click', () => void speakVerse())

  // Player bar
  $('play').addEventListener('click', onPlay)
  $('prev').addEventListener('click', () => void command('voice.previous'))
  $('next').addEventListener('click', () => void command('voice.next'))
  $('stop').addEventListener('click', () => void stop())
  $('skip').addEventListener('click', () => void queueCommand('voice.skip'))
  $('clear-queue').addEventListener('click', () => void queueCommand('voice.clearQueue'))
  for (const name of POPS) {
    $(`${name}-btn`).addEventListener('click', () => openPopover(popover === name ? null : name))
  }
  document.addEventListener('pointerdown', (e) => {
    if (!popover) return
    const target = e.target as Node
    if ($(`${popover}-pop`).contains(target) || $(`${popover}-btn`).contains(target)) return
    openPopover(null, false)
  })
  document.addEventListener('keydown', onPanelKey)
  for (const list of [$('speed-list'), $('quiet-list')]) list.addEventListener('keydown', (e) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    const items = [...list.querySelectorAll<HTMLElement>('.pop-option')]
    const at = items.indexOf(document.activeElement as HTMLElement)
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
    items[next]?.focus()
  })
  const slider = $<HTMLInputElement>('volume')
  let volumeTimer: ReturnType<typeof setTimeout> | undefined
  slider.addEventListener('input', () => {
    paintVolume(Number(slider.value))
    clearTimeout(volumeTimer)
    volumeTimer = setTimeout(() => void save({ volume: Number(slider.value) }), 250)
  })
  slider.addEventListener('change', () => {
    clearTimeout(volumeTimer)
    void save({ volume: Number(slider.value) })
  })
  $('mute').addEventListener('click', () => {
    if (config.volume > 0) {
      updateView({ lastVolume: config.volume })
      void save({ volume: 0 })
    } else void save({ volume: view.lastVolume || 100 })
    slider.value = String(config.volume)
  })

  // Tabs
  const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
  for (const tab of tabs) tab.addEventListener('click', () => setPage(tab.dataset.page as M.Page))
  document.querySelector('.tabbar')!.addEventListener('keydown', (e) => {
    const key = (e as KeyboardEvent).key
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return
    e.preventDefault()
    const at = tabs.findIndex((t) => t.dataset.page === view.page)
    const next = key === 'Home' ? 0 : key === 'End' ? tabs.length - 1 : (at + (key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
    setPage(tabs[next].dataset.page as M.Page, true)
  })

  // Transcript: seek by sentence, and smart autoscroll
  const box = transcript()
  box.addEventListener('click', (e) => {
    const line = (e.target as HTMLElement).closest<HTMLElement>('.line')
    if (line) activateLine(Number(line.dataset.i))
  })
  box.addEventListener('keydown', (e) => {
    // Scrolling the transcript by keyboard stops following, like a wheel does.
    if (['PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) stopFollowing()
  })
  box.addEventListener('wheel', stopFollowing, { passive: true })
  box.addEventListener('touchmove', stopFollowing, { passive: true })
  box.addEventListener('scroll', () => {
    if (M.isUserScroll(lastProgrammatic, Date.now())) stopFollowing()
  }, { passive: true })
  $('jump').addEventListener('click', () => {
    following = true
    $('jump').hidden = true
    scrollToCurrent(true)
  })
  new ResizeObserver(() => scrollToCurrent(false, true)).observe(box)

  // History
  $<HTMLInputElement>('record-history').addEventListener('change', (e) => void save({ recordHistory: (e.target as HTMLInputElement).checked }))
  $('clear-history').addEventListener('click', () => void command('voice.clearHistory'))
  for (const button of $('who').querySelectorAll<HTMLButtonElement>('[data-who]')) {
    button.addEventListener('click', () => updateView({ who: button.dataset.who as M.Who }))
  }
  $('who').addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return
    e.preventDefault()
    const order: M.Who[] = ['all', 'assistant', 'user']
    const next = order[(order.indexOf(view.who) + (e.key === 'ArrowRight' ? 1 : 2)) % 3]
    updateView({ who: next })
    requestAnimationFrame(() => $('who').querySelector<HTMLElement>(`[data-who="${next}"]`)?.focus())
  })
  $<HTMLSelectElement>('workspace-filter').addEventListener('change', (e) => updateView({ workspace: (e.target as HTMLSelectElement).value }))

  // Settings switches
  for (const input of document.querySelectorAll<HTMLInputElement>('[data-setting]')) {
    input.addEventListener('change', () => void save({ [input.dataset.setting!]: input.checked } as Partial<M.Config>))
  }
}

function onActivity(value: unknown): void {
  activity = M.parseActivity(value)
  if (pending && (activity.playback.phase !== 'idle' || activity.requested)) pending = null
  if (localPreparing && (activity.setup.phase !== 'idle' || activity.preparingVoice === localPreparing)) localPreparing = null
  render()
}

async function load<T>(run: () => Promise<T>): Promise<T | null> {
  try {
    return await run()
  } catch {
    return null
  }
}

async function start(): Promise<void> {
  bind()
  orca.settings.onDidChange(() => void reloadSettings())
  orca.storage.onDidChange(({ key }) => {
    if (key === ACTIVITY_KEY) void load(() => orca.storage.get(ACTIVITY_KEY)).then(onActivity)
    else if (key === HISTORY_KEY) void load(() => orca.storage.get(HISTORY_KEY)).then((v) => { history = M.parseHistory(v); render() })
  })
  const [, storedActivity, storedHistory, storedView, storedModels] = await Promise.all([
    reloadSettings(),
    load(() => orca.storage.get(ACTIVITY_KEY)),
    load(() => orca.storage.get(HISTORY_KEY)),
    load(() => orca.storage.get(M.VIEW_KEY)),
    load(() => orca.storage.get(ELEVENLABS_MODELS_KEY))
  ])
  view = M.parseView(storedView)
  history = M.parseHistory(storedHistory)
  models = parseElevenLabsModels(storedModels)
  modelsLoaded = true
  if (isElevenLabs(config.voice) || browsingElevenLabs) void refreshElevenLabs()
  onActivity(storedActivity)
  if (!storedHistory) {
    const answer = await load(() => orca.plugin.request('voice.history'))
    if (answer) history = answer.entries
  }
  render()
  // Tell the worker this panel is showing; auto-read pauses when the heartbeats stop.
  const beat = (visible: boolean) => { orca.plugin.request('voice.panelVisible', { visible }).catch(() => {}) }
  beat(true)
  setInterval(() => beat(true), 2_000)
  addEventListener('pagehide', () => beat(false))
  // Relative times stay fresh.
  setInterval(render, 30_000)
}

void start()
