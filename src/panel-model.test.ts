import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import * as M from './panel-model.ts'
import { VERSES } from './verses.ts'
import { DEFAULT_ELEVENLABS_MODEL, elevenLabsLanguages, elevenLabsVoiceMatches, parseElevenLabsModels } from './elevenlabs-models.ts'
import type { Activity, HistoryEntry, PlaybackStatus } from './protocol.ts'

const root = new URL('../', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, root), 'utf8')

const history: HistoryEntry[] = [
  { id: 'a2', role: 'assistant', text: 'Second reply. It has two sentences.', workspace: 'calmet', timestamp: 2000, source: 'claude' },
  { id: 'u1', role: 'user', text: 'My prompt', workspace: 'lectio', timestamp: 1500 },
  { id: 'a1', role: 'assistant', text: 'First reply', workspace: 'lectio', timestamp: 1000 }
]

function activity(playback: PlaybackStatus = { phase: 'idle' }, extra: Partial<Activity> = {}): Activity {
  return { ...M.EMPTY_ACTIVITY, playback, ...extra }
}

const config = (patch: Partial<M.Config> = {}): M.Config => ({ ...M.DEFAULTS, ...patch })

test('settings are parsed with defaults, clamped volume and known rates only', () => {
  const c = M.parseSettings({ enabled: false, volume: 140, rate: '+999%', voice: '  ', readLinksAndIds: true })
  assert.equal(c.enabled, false)
  assert.equal(c.volume, 100)
  assert.equal(c.rate, '-5%')
  assert.equal(c.voice, M.DEFAULTS.voice)
  assert.equal(c.readLinksAndIds, true)
  assert.equal(M.parseSettings({ volume: -3 }).volume, 0)
})

test('view preferences survive junk and keep favourites', () => {
  assert.deepEqual(M.parseView(null), M.VIEW_DEFAULTS)
  const v = M.parseView({ page: 'settings', who: 'user', favourites: ['x', 3], lastVolume: 0 })
  assert.equal(v.page, 'settings')
  assert.equal(v.who, 'user')
  assert.deepEqual(v.favourites, ['x'])
  assert.equal(v.lastVolume, 100)
  assert.equal(v.elevenLabsLanguage, '')
  assert.equal(v.elevenLabsVerifiedOnly, false)
  const filters = M.parseView({ elevenLabsLanguage: 'it-IT', elevenLabsVerifiedOnly: true })
  assert.equal(filters.elevenLabsLanguage, 'it')
  assert.equal(filters.elevenLabsVerifiedOnly, true)
  assert.equal(M.parseView({ page: 'nope' }).page, 'player')
})

test('idle player names the latest reply workspace and plays nothing on its own', () => {
  const p = M.playerView(activity(), history, config({ enabled: false }), null)
  assert.equal(p.state, 'idle')
  assert.equal(p.title, 'calmet')
  assert.equal(p.status, '', 'the normal state shows no status word')
  assert.match(p.description, /auto-read off/)
  assert.equal(p.canStop, false)
  assert.equal(M.playerView(activity(), [], config(), null).description, 'Nothing to read yet')
  assert.equal(M.playerView(activity({ phase: 'idle' }, { setup: { phase: 'error', voice: M.DEFAULTS.voice } }), history, config(), null).status, 'Voice setup failed')
})

test('playing player shows the workspace being read, not the voice', () => {
  const playing = activity({ phase: 'playing', entry: 'u1', sentence: 2, sentences: 4, pid: 9, lines: ['a', 'b', 'c', 'd'] })
  const p = M.playerView(playing, history, config(), null)
  assert.equal(p.state, 'playing')
  assert.equal(p.title, 'lectio')
  assert.equal(p.status, '', 'no Speaking or sentence count in the bar')
  assert.equal(p.description, 'Reading lectio, sentence 2 of 4')
  assert.ok(p.progress! > 0 && p.progress! < 1)
  assert.equal(p.canNext, true)
  const last = M.playerView(activity({ phase: 'playing', paused: true, sentence: 4, sentences: 4 }), history, config(), null)
  assert.equal(last.state, 'paused')
  assert.equal(last.canNext, false)
  assert.equal(M.playerView(activity({ phase: 'playing', sentence: 4, sentences: 4, estimated: true }), history, config(), null).canNext, true)
})

test('verse and selection reads are titled by their label or source', () => {
  assert.equal(M.playbackTitle({ phase: 'playing', label: 'John 3:16' }, history), 'John 3:16')
  assert.equal(M.playbackTitle({ phase: 'playing', source: 'selection' }, history), 'Selected text')
})

test('preparing and setup states come from the request, the worker or voice setup', () => {
  assert.equal(M.playerView(activity(), history, config(), { entry: null }).state, 'preparing')
  assert.equal(M.playerView(activity({ phase: 'idle' }, { requested: { entry: null } }), history, config(), null).state, 'preparing')
  const setup = M.playerView(activity({ phase: 'loading' }, { setup: { phase: 'downloading', progress: 0.5 } }), history, config(), null)
  assert.equal(setup.state, 'setup')
  assert.equal(setup.status, 'Setting up voice')
  assert.equal(M.playerView(activity(), history, config(), { entry: 'u1' }).status, 'Preparing')
  assert.equal(M.playerView(activity(), history, config(), { entry: 'u1' }).title, 'lectio')
  assert.equal(setup.canStop, true)
})

test('transcript highlights a word only with real word timing', () => {
  const lines = ['One two three.', 'Four  five six.']
  const withWord = M.transcriptView(activity({ phase: 'playing', pid: 4, sentence: 2, lines, wordIndex: 1 }), history, config(), null)
  assert.equal(withWord.mode, 'lines')
  if (withWord.mode !== 'lines') return
  assert.equal(withWord.reading, true)
  assert.equal(withWord.current, 1)
  assert.deepEqual(withWord.word, { start: 6, end: 10 })
  assert.equal(lines[1].slice(withWord.word!.start, withWord.word!.end), 'five')
  const cueOnly = M.transcriptView(activity({ phase: 'playing', pid: 4, sentence: 1, lines }), history, config(), null)
  assert.equal(cueOnly.mode === 'lines' && cueOnly.word, null)
  assert.equal(M.wordRange('a b', 5), null)
  assert.equal(M.wordRange('a b', -1), null)
})

test('auto-read off with history on still shows the latest reply as sentence rows, ready to play', () => {
  const now = 2000 + 60_000
  const t = M.transcriptView(activity(), history, config({ enabled: false, recordHistory: true }), null, now)
  assert.equal(t.mode, 'lines')
  if (t.mode !== 'lines') return
  assert.equal(t.entry?.id, 'a2')
  assert.equal(t.reading, false)
  assert.equal(t.current, null)
  assert.equal(t.label, 'Latest saved reply')
  assert.equal(t.meta, 'calmet \u00b7 1 min ago')
  assert.deepEqual(t.lines, ['Second reply.', 'It has two sentences.'])
  const off = M.transcriptView(activity(), history, config({ recordHistory: false }), null)
  assert.equal(off.mode, 'empty')
  assert.equal(M.transcriptView(activity(), [], config(), null).mode, 'empty')
  assert.equal(M.transcriptView(activity(), history, config(), { entry: null }).mode, 'empty')
})

test('open-agent action is available for a displayed reply while idle, not for prompts or previews', () => {
  const idleReply = M.transcriptView(activity(), history, config(), null)
  assert.equal(M.openableReply(idleReply)?.id, 'a2')

  const prompt = M.transcriptView(
    activity({ phase: 'playing', entry: 'u1', lines: ['My prompt'] }),
    history,
    config(),
    null
  )
  assert.equal(M.openableReply(prompt), null)

  const unlinked = M.transcriptView(
    activity(),
    [{ id: 'unlinked', role: 'assistant', text: 'Reply without workspace metadata' }],
    config(),
    null
  )
  assert.equal(M.openableReply(unlinked)?.id, 'unlinked')
  assert.equal(M.openableReply({ mode: 'preview', label: 'Selected text', meta: '', text: 'Copied' }), null)
})

test('one view: the same rows idle, while getting ready and while reading, so nothing jumps', () => {
  const known = { a2: ['Second reply.', 'It has two sentences.'] }
  const idle = M.transcriptView(activity(), history, config(), null, 0, known)
  const ready = M.transcriptView(activity(), history, config(), { entry: 'a2' }, 0, known)
  const reading = M.transcriptView(activity({ phase: 'playing', entry: 'a2', pid: 7, sentence: 2, sentences: 2, lines: known.a2 }), history, config(), null, 0, known)
  for (const t of [idle, ready, reading]) assert.equal(t.mode, 'lines')
  if (idle.mode !== 'lines' || ready.mode !== 'lines' || reading.mode !== 'lines') return
  assert.deepEqual(idle.lines, reading.lines)
  assert.deepEqual(ready.lines, reading.lines)
  assert.equal(ready.label, 'Getting ready')
  assert.equal(reading.label, 'calmet', 'the title alone while reading')
  assert.equal(reading.meta, M.relativeTime(2000, 0), 'and the time')
  assert.equal(reading.current, 1)
})

test('worker rows win over the local sentence split', () => {
  const t = M.transcriptView(activity(), history, config(), null, 0, { a2: ['Cleaned line.'] })
  assert.deepEqual(t.mode === 'lines' && t.lines, ['Cleaned line.'])
})

test('sentence split keeps version numbers and paragraphs', () => {
  assert.deepEqual(M.splitSentences('Installed 1.25.0. Tests pass!\n\nNext: push? Yes.'), ['Installed 1.25.0.', 'Tests pass!', 'Next: push?', 'Yes.'])
  assert.deepEqual(M.splitSentences('He said "done." Then left.'), ['He said "done."', 'Then left.'])
  assert.deepEqual(M.splitSentences('  '), [])
  assert.deepEqual(M.splitSentences('- **Same rows:** see `panel.ts` and [the docs](https://x.y).\n## Next'), ['Same rows: see panel.ts and the docs.', 'Next'])
})

test('clicking a row while idle starts that reply there', () => {
  const entry = history[0]
  const lines = ['A.', 'B.', 'C.']
  assert.deepEqual(M.startFrom(entry, lines, 0, false), { kind: 'entry', id: 'a2' })
  assert.deepEqual(M.startFrom(entry, lines, 2, true), { kind: 'entry', id: 'a2', startSentence: 3 })
  assert.deepEqual(M.startFrom(entry, lines, 1, false), { kind: 'text', text: 'B. C.', label: 'calmet' })
})

test('autoscroll only moves when following and the sentence leaves the view', () => {
  const viewport = { top: 100, bottom: 400 }
  assert.equal(M.shouldScroll({ top: 150, bottom: 180 }, viewport, true), false)
  assert.equal(M.shouldScroll({ top: 380, bottom: 420 }, viewport, true), true)
  assert.equal(M.shouldScroll({ top: 60, bottom: 90 }, viewport, true), true)
  assert.equal(M.shouldScroll({ top: 380, bottom: 420 }, viewport, false), false)
  assert.equal(M.isUserScroll(1000, 1500), false)
  assert.equal(M.isUserScroll(1000, 2500), true)
})

test('history rows show preparing, playing and paused for their own entry', () => {
  const a = history[0]
  assert.equal(M.entryState(a, activity(), { entry: 'a2' }), 'preparing')
  assert.equal(M.entryState(a, activity({ phase: 'idle' }, { requested: { entry: 'a2' } }), null), 'preparing')
  assert.equal(M.entryState(a, activity({ phase: 'loading', entry: 'a2' }), null), 'preparing')
  assert.equal(M.entryState(a, activity({ phase: 'playing', entry: 'a2' }), null), 'playing')
  assert.equal(M.entryState(a, activity({ phase: 'playing', entry: 'a2', paused: true }), null), 'paused')
  assert.equal(M.entryState(history[1], activity({ phase: 'playing', entry: 'a2' }), null), 'idle')
})

test('history filters by speaker and workspace, with clear empty states', () => {
  const view = (patch: Partial<M.ViewPrefs>) => ({ ...M.VIEW_DEFAULTS, ...patch })
  assert.deepEqual(M.historyView(history, view({ who: 'assistant' }), true).shown.map((e) => e.id), ['a2', 'a1'])
  assert.deepEqual(M.historyView(history, view({ workspace: 'lectio', who: 'user' }), true).shown.map((e) => e.id), ['u1'])
  const gone = M.historyView(history, view({ workspace: 'deleted' }), true)
  assert.equal(gone.workspace, 'all')
  assert.deepEqual(gone.workspaces, ['calmet', 'lectio'])
  assert.equal(M.historyView([], view({}), true).empty, 'History starts with the first agent reply.')
  assert.equal(M.historyView([], view({}), false).empty, 'Turn on Save history to keep new messages.')
  assert.equal(M.historyView(history, view({ who: 'user', workspace: 'calmet' }), true).empty, 'No messages match these filters.')
})

test('relative times read naturally', () => {
  const now = 10_000_000
  assert.equal(M.relativeTime(now - 5_000, now), 'just now')
  assert.equal(M.relativeTime(now - 5 * 60_000, now), '5 min ago')
  assert.equal(M.relativeTime(now - 3 * 3_600_000, now), '3 h ago')
  assert.equal(M.relativeTime(now - 26 * 3_600_000, now), 'yesterday')
})

test('voice picker marks Edge voices and keeps Edge favourites to the Edge engine', () => {
  const view = { ...M.VIEW_DEFAULTS, favourites: ['en-US-AndrewMultilingualNeural', 'piper:en_US-ryan-high'] }
  const piper = M.voicePicker(config(), view, [], null)
  assert.equal(piper.engine, 'piper')
  assert.deepEqual(piper.engines.map((e) => e.value), ['piper', 'edge', 'elevenlabs'])
  assert.deepEqual(piper.quick.map((q) => q.value), ['piper:en_US-ryan-high'])
  assert.equal(piper.edgeNotice, false)
  assert.equal(JSON.stringify(piper.voices).includes('• Edge'), false)
  const edge = M.voicePicker(config({ voice: 'en-US-AndrewMultilingualNeural' }), view, [], null)
  assert.equal(edge.engine, 'edge')
  assert.equal(edge.edgeNotice, true)
  assert.equal(edge.quick.length, 2)
  assert.equal(M.voicePicker(config({ voice: 'en-US-AndrewMultilingualNeural' }), { ...view, edgeNoticeClosedFor: 'en-US-AndrewMultilingualNeural' }, [], null).edgeNotice, false)
  assert.equal(M.displayName('en-US-AndrewMultilingualNeural'), 'Andrew • Edge')
})

test('voice groups become labelled optgroups without dividers', () => {
  const groups = M.voicePicker(config(), M.VIEW_DEFAULTS, [], null).voices
  assert.ok(groups.length >= 1)
  for (const g of groups) {
    assert.ok(g.options.length > 0)
    for (const o of g.options) assert.ok(!o.value.startsWith('__divider__'))
    if (g.label) assert.ok(!g.label.includes('─'))
  }
})

test('switching engine keeps the language when it can, else the default Piper voice', () => {
  assert.deepEqual(M.engineSwitch('piper', 'multilingual', []), { voice: M.DEFAULTS.voice, language: null })
  const kokoro = [{ id: 'kokoro:af_heart', label: 'Heart', lang: 'en-US', engine: 'kokoro' as const }]
  assert.deepEqual(M.engineSwitch('kokoro', 'en-US', kokoro), { voice: 'kokoro:af_heart', language: 'en-US' })
  const picker = M.voicePicker(config({ voice: 'kokoro:af_heart' }), M.VIEW_DEFAULTS, kokoro, null)
  assert.deepEqual(picker.engines.map((e) => e.value), ['piper', 'kokoro', 'edge', 'elevenlabs'])
  assert.deepEqual(picker.voices, [{ label: null, options: [{ value: 'kokoro:af_heart', label: 'Heart' }] }])
})

test('changing language keeps a voice that is in both lists', () => {
  const c = config({ voice: 'en-US-AndrewMultilingualNeural' })
  assert.equal(M.languageSwitch('multilingual', c, []), null)
  const next = M.languageSwitch('fr-FR', config(), [])
  assert.ok(next && next.length > 0)
})

test('speed presets keep a saved rate from the longer list visible', () => {
  const labels = M.speedOptions('+25%').map((o) => o.label)
  assert.deepEqual(labels, ['0.75x', '1x', '1.25x', '1.32x', '1.5x', '1.64x', '2x'])
  assert.equal(M.speedOptions('+0%').some((o) => o.label === '1.25x'), false)
  assert.equal(M.speedLabel('+50%'), '1.5x')
})

test('volume icon follows the level', () => {
  assert.equal(M.volumeIcon(0), 'volume-x')
  assert.equal(M.volumeIcon(30), 'volume-1')
  assert.equal(M.volumeIcon(80), 'volume-2')
})

test('setup status names the engine and shows progress', () => {
  assert.deepEqual(M.setupView({ phase: 'installing', voice: 'kokoro:af_heart' }, 'kokoro:af_heart', null), { kind: 'busy', text: 'Installing Kokoro…' })
  assert.equal(M.setupView({ phase: 'installing' }, M.DEFAULTS.voice, null)!.text, 'Installing Piper…')
  const d = M.setupView({ phase: 'downloading', progress: 0.42 }, 'piper:en_US-ryan-high', null)!
  assert.equal(d.kind, 'progress')
  assert.equal(d.percent, 42)
  assert.equal(M.setupView({ phase: 'error', voice: 'x', message: 'Boom' }, 'x', null)!.text, 'Boom')
  assert.equal(M.setupView({ phase: 'error', voice: 'other' }, 'x', null), null)
  assert.equal(M.setupView({ phase: 'idle' }, M.DEFAULTS.voice, null), null)
})

test('the cross button reads a verse labelled by its reference, never twice in a row', () => {
  const first = M.verseRequest(() => 0)
  const verse = VERSES.find((v) => v.ref === first.label)
  assert.ok(verse)
  assert.ok(first.text.includes(verse!.text))
  const second = M.verseRequest(() => 0, first.label)
  assert.notEqual(second.label, first.label)
})

test('activity and history from storage are parsed safely', () => {
  assert.deepEqual(M.parseActivity(null), M.EMPTY_ACTIVITY)
  assert.equal(M.parseActivity({ playback: { phase: 'playing' } }).setup.phase, 'idle')
  assert.deepEqual(M.parseHistory({ entries: [{ id: 'x', role: 'user', text: 't' }, null, 3] }).map((e) => e.id), ['x'])
  assert.deepEqual(M.parseHistory('junk'), [])
})

test('the manifest points at the HTML frame panel', () => {
  const manifest = JSON.parse(read('orca-plugin.json'))
  const panel = manifest.contributes.panels[0]
  assert.equal(panel.entry, 'panel/index.html')
  assert.equal(panel.ui, 'html')
  assert.ok(read('panel/index.html').includes('src="panel.ts"'))
  assert.equal(manifest.contributes.settings.some((s: { key: string }) => s.key === 'volume'), true)
})

test('panel colours come only from theme variables', () => {
  const css = read('panel/style.css')
  assert.equal(/#[0-9a-f]{3,8}\b/i.test(css), false, 'no hex colours')
  assert.equal(/\b(rgb|rgba|hsl|hsla|oklch)\(/i.test(css), false, 'no literal colour functions')
  assert.equal(/(?<![-\w])(white|black)(?![-\w])/i.test(css), false, 'no named colours')
  assert.ok(css.includes('var(--orca-primary'))
})

test('the panel files use no em dashes', () => {
  for (const file of ['panel/index.html', 'panel/panel.ts', 'panel/style.css', 'panel/icons.ts', 'src/panel-model.ts']) {
    assert.equal(read(file).includes('\u2014'), false, file)
  }
})

test('every action and the protocol requests are wired in the frame', () => {
  const ts = read('panel/panel.ts')
  for (const name of ['voice.speakLast', 'voice.speakEntry', 'voice.openEntry', 'voice.speakSelection', 'voice.speakText', 'voice.seek', 'voice.pause', 'voice.resume', 'voice.previous', 'voice.next', 'voice.stop', 'voice.test', 'voice.history', 'voice.clearHistory', 'voice.prepareUninstall']) {
    assert.ok(ts.includes(`'${name}'`), name)
  }
  const html = read('panel/index.html')
  for (const id of ['auto-read', 'last-reply', 'last-prompt', 'read-selection', 'transcript', 'open-agent', 'jump', 'play', 'prev', 'next', 'stop', 'speed-pop', 'volume-pop', 'voice-pop', 'record-history', 'clear-history', 'workspace-filter', 'verse', 'cleanup']) {
    assert.ok(html.includes(`id="${id}"`), id)
  }
  for (const key of ['recordHistory', 'readLinksAndIds', 'focusedWorkspaceOnly', 'muteBackground', 'opencodeIntegration']) {
    assert.ok(html.includes(`data-setting="${key}"`), key)
  }
  assert.equal(html.includes('data-setting="volume"'), false, 'volume lives in the player bar')
})

test('the tab bar sits at the top, under the header, and the player bar at the bottom', () => {
  const html = read('panel/index.html')
  const header = html.indexOf('</header>')
  const tabs = html.indexOf('class="tabbar"')
  const main = html.indexOf('<main')
  const footer = html.indexOf('<footer')
  assert.ok(header < tabs && tabs < main, 'tab bar between header and pages')
  assert.ok(footer > main && html.indexOf('id="player"') > footer, 'player bar in the bottom dock')
  assert.equal(html.slice(footer).includes('role="tablist"'), false)
})

test('rows invite a click: pointer, hover and focus tint, and a Read from here title', () => {
  const css = read('panel/style.css')
  assert.match(css, /\.line \{[^}]*cursor: pointer/)
  assert.match(css, /\.line:hover, \.line:focus-visible \{ background: var\(--hover-tint\)/)
  const ts = read('panel/panel.ts')
  assert.ok(ts.includes("title: 'Read from here'"))
  assert.ok(ts.includes("'voice.transcript'"))
  assert.ok(ts.includes('startSentence'))
})

test('a read is never titled with the plugin name', () => {
  const play = (patch: Partial<PlaybackStatus>): PlaybackStatus => ({ phase: 'playing', ...patch })
  const noWorkspace: HistoryEntry[] = [{ id: 'x', role: 'assistant', text: 't', source: 'claude' }, { id: 'y', role: 'user', text: 'p' }]
  assert.equal(M.playbackTitle(play({ entry: 'a2' }), history), 'calmet', 'workspace first')
  assert.equal(M.playbackTitle(play({ label: 'John 3:16' }), history), 'John 3:16', 'then the speakText label')
  assert.equal(M.playbackTitle(play({ entry: 'x' }), noWorkspace), 'Claude Code', 'then the agent of the entry')
  assert.equal(M.playbackTitle(play({ entry: 'y' }), noWorkspace), 'My prompt')
  assert.equal(M.playbackTitle(play({ entry: 'gone', source: 'opencode' }), history), 'OpenCode', 'unsaved reply: the agent from the source')
  assert.equal(M.playbackTitle(play({ source: 'codex' }), history), 'Codex')
  assert.equal(M.playbackTitle(play({ source: 'antigravity' }), history), 'Antigravity')
  assert.equal(M.playbackTitle(play({ source: 'orca' }), history), 'Orca chat')
  assert.equal(M.playbackTitle(play({ source: 'selection' }), history), 'Selected text')
  assert.equal(M.playbackTitle(play({ source: 'test' }), history), 'Voice sample')
  assert.equal(M.playbackTitle(play({ source: 'manual' }), history), 'Agent reply')
  assert.equal(M.playbackTitle(play({}), history), 'Agent reply')
  for (const state of [M.playerView(activity({ phase: 'loading' }), [], config(), null), M.playerView(activity(), [], config(), { entry: null }), M.playerView(activity(), [], config(), null)]) {
    assert.notEqual(state.title, 'AgentVoice')
  }
  assert.equal(M.playerView(activity(), [], config(), { entry: null }).title, '', 'preparing with no known title shows nothing')
})

test('up next lists waiting replies by workspace or agent, and hides when empty', () => {
  const queued = activity({ phase: 'playing', queue: [
    { id: 'q1', workspace: 'calmet', agent: 'claude', preview: 'First waiting reply with a fairly long start that goes on and on and on past the preview limit for sure.' },
    { id: 'q2', agent: 'codex', preview: '' },
    { id: 'q3', preview: 'Third' }
  ], queued: 3 })
  const q = M.queueView(queued)
  assert.equal(q.count, 3)
  assert.deepEqual(q.rows.map((r) => r.title), ['calmet', 'Codex', 'Agent reply'])
  assert.ok(q.rows[0].preview.length <= 90 && q.rows[0].preview.endsWith('…'))
  assert.equal(q.rows[1].preview, '')
  assert.deepEqual(M.queueView(activity()), { count: 0, ready: 0, rows: [] })
  assert.equal(M.queueView(activity({ phase: 'idle', queued: 2 })).count, 2, 'count without rows still shows the badge')
  assert.equal(M.badgeText(3), '3')
  assert.equal(M.badgeText(12), '9+')
})

test('announceWorkspace is a setting, on by default, with a Settings switch', () => {
  assert.equal(M.DEFAULTS.announceWorkspace, true)
  assert.equal(M.parseSettings({ announceWorkspace: false }).announceWorkspace, false)
  const html = read('panel/index.html')
  assert.ok(html.includes('data-setting="announceWorkspace"'))
  assert.ok(html.includes('Say the workspace name before a reply from another workspace'))
  for (const id of ['skip', 'queue-badge', 'up-next', 'up-next-list', 'clear-queue']) assert.ok(html.includes(`id="${id}"`), id)
  const ts = read('panel/panel.ts')
  assert.ok(ts.includes("queueCommand('voice.skip')") && ts.includes("queueCommand('voice.clearQueue')"))
})

test('readWhenSidebarHidden is off by default, has a switch, and the panel sends visibility heartbeats', () => {
  assert.equal(M.DEFAULTS.readWhenSidebarHidden, false)
  assert.equal(M.parseSettings({ readWhenSidebarHidden: true }).readWhenSidebarHidden, true)
  assert.equal(M.parseSettings({ readWhenSidebarHidden: 'yes' }).readWhenSidebarHidden, false)
  const html = read('panel/index.html')
  assert.ok(html.includes('data-setting="readWhenSidebarHidden"'))
  assert.ok(html.includes('Keep reading when the sidebar is collapsed'))
  const ts = read('panel/panel.ts')
  assert.ok(ts.includes("'voice.panelVisible', { visible }"))
  assert.ok(ts.includes("addEventListener('pagehide'"))
})

test('Read tables aloud and Read technical output are off by default, each with a switch', () => {
  const html = read('panel/index.html')
  const ts = read('panel/panel.ts')
  for (const [key, title, on] of [
    ['readTables', 'Read tables aloud', false],
    ['readTechnicalOutput', 'Read technical output', false]
  ] as const) {
    assert.equal(M.DEFAULTS[key], on)
    assert.equal(M.parseSettings({})[key], on)
    assert.equal(M.parseSettings({ [key]: !on })[key], !on)
    assert.equal(M.parseSettings({ [key]: 'yes' })[key], on)
    assert.match(html, new RegExp(`<strong>${title}</strong><small>[^<]+</small></span>\\s*<input data-setting="${key}"`))
    assert.ok(ts.includes(`\${config.${key}}`), `${key} changes the transcript, so it is asked for again`)
  }
})

test('held replies are marked, and Skip counts only the ones it can start', () => {
  const held = { id: 'h1', workspace: 'calmet', preview: 'Old', held: true }
  const mixed = M.queueView(activity({ phase: 'playing', queue: [held, { id: 'q2', preview: 'New' }], queued: 2 }))
  assert.deepEqual([mixed.count, mixed.ready], [2, 1])
  assert.deepEqual(mixed.rows.map((r) => r.held), [true, false])
  const onlyHeld = M.queueView(activity({ phase: 'playing', queue: [held], queued: 1 }))
  assert.deepEqual([onlyHeld.count, onlyHeld.ready], [1, 0])
  assert.equal(M.queueView(activity({ phase: 'playing', queued: 2 })).ready, 2)
  const ts = read('panel/panel.ts')
  assert.ok(ts.includes('skip.hidden = q.ready === 0'), 'Skip hides when only held replies wait')
  assert.ok(ts.includes('M.badgeText(q.ready)'))
})

test('every Up next entry has a play button that reads it now', () => {
  const ts = read('panel/panel.ts')
  assert.ok(ts.includes("orca.plugin.request('voice.playQueued', { id })"))
  assert.ok(ts.includes('playQueued(row.id)'))
  assert.ok(ts.includes("row.held ? el('span', { class: 'held', text: 'Waiting for you' }) : null"))
})

test('Current workspace only shows the workspace name switch as off, and keeps the saved choice', () => {
  const on = M.announceSwitch(config({ focusedWorkspaceOnly: true, announceWorkspace: true }))
  assert.deepEqual([on.checked, on.disabled, on.hint], [false, true, 'Not needed with Current workspace only.'])
  const off = M.announceSwitch(config({ focusedWorkspaceOnly: false, announceWorkspace: true }))
  assert.deepEqual([off.checked, off.disabled], [true, false])
  assert.equal(M.announceSwitch(config({ focusedWorkspaceOnly: false, announceWorkspace: false })).checked, false)
})

test('typing searches the language list like a native select', () => {
  const labels = ['English (US)', 'English (UK)', 'French (France)', 'Español', 'Estonian']
  assert.equal(M.typeAhead(labels, 'f', 0), 2)
  assert.equal(M.typeAhead(labels, 'e', 0), 1, 'a first letter moves on from the current one')
  assert.equal(M.typeAhead(labels, 'ee', 1), 3, 'a repeated letter steps on')
  assert.equal(M.typeAhead(labels, 'en', 1), 1, 'a longer search may stay')
  assert.equal(M.typeAhead(labels, 'ESPAN', 0), 3)
  assert.equal(M.typeAhead(labels, 'z', 0), -1)
  assert.equal(M.typeAhead([], 'a', -1), -1)
})

test('every language in the picker has an inlined flag', () => {
  const flags = read('panel/flags.ts')
  for (const voice of ['en-US-AvaNeural', M.DEFAULTS.voice]) {
    for (const l of M.voicePicker(config({ voice }), M.VIEW_DEFAULTS, [], null).languages) {
      assert.ok(l.flag === 'globe' || flags.includes(`\n  ${l.flag}: '<`), l.value)
    }
  }
})

test('quiet mode: label, end and menu', () => {
  const now = new Date(2026, 11, 19, 15, 0).getTime()
  const until = new Date(2026, 11, 19, 15, 30).getTime()
  assert.equal(M.quietLabel(until, now), 'Quiet until 15:30')
  assert.equal(M.quietLabel(until, until), null)
  assert.equal(M.quietLabel(M.QUIET_ALWAYS, now), 'Quiet until you turn it off')
  assert.equal(M.quietLabel(0, now), null)
  assert.equal(M.quietLabel(undefined, now), null)
  assert.deepEqual(M.quietOptions(false).map((o) => o.mode), ['30', '60', 'on'])
  assert.equal(M.quietOptions(true)[0].mode, 'off')
})

test('ElevenLabs keeps stable IDs, omits language guesses and distinguishes namesakes', () => {
  const voice = 'elevenlabs:voice-a'
  const other = 'elevenlabs:voice-b'
  const catalog: M.Extra[] = [
    { id: voice, label: 'Voce', engine: 'elevenlabs' },
    { id: other, label: 'Voce', engine: 'elevenlabs' }
  ]
  const prefs = { ...M.VIEW_DEFAULTS, favourites: [voice, 'en-US-AvaNeural'] }
  const settings = M.parseSettings({ voice })
  const picker = M.voicePicker(settings, prefs, catalog, 'it-IT')
  assert.equal(picker.engine, 'elevenlabs')
  assert.deepEqual(picker.languages, [])
  assert.deepEqual(picker.voices[0].options, [{ value: voice, label: 'Voce (voice-a)' }, { value: other, label: 'Voce (voice-b)' }])
  assert.deepEqual(picker.quick, [{ value: voice, label: 'Voce' }])
  const restored = M.voicePicker(settings, prefs, [], null)
  assert.equal(restored.voices[0].options[0].value, voice)
  assert.equal(M.voicePicker(M.DEFAULTS, prefs, [], null).engine, 'piper')
  assert.equal(M.engineOf('en-US-AvaNeural'), 'edge')
})

test('ElevenLabs filters by language, model and exact verification', () => {
  const flash = { id: 'eleven_flash_v2_5', label: 'Flash' }
  const multilingual = { id: DEFAULT_ELEVENLABS_MODEL, label: 'Multilingual' }
  const voices = [
    { id: 'it-tag', label: 'Tagged', language: 'it-IT' },
    { id: 'it-flash', label: 'Flash voice', language: 'en', verifiedLanguages: [{ language: 'it', model: flash.id }] },
    { id: 'it-v2', label: 'V2 voice', verifiedLanguages: [{ language: 'it', model: multilingual.id }] },
    { id: 'en-flash', label: 'English', verifiedLanguages: [{ language: 'en', model: flash.id }] },
    { id: 'no-metadata', label: 'Legacy voice' },
    { id: 'queued', label: 'Training', language: 'it', unreadyModels: [flash.id] }
  ]
  assert.deepEqual([...elevenLabsVoiceMatches(flash, 'it', false, voices)], [
    ['it-tag', false], ['it-flash', true], ['it-v2', false]
  ])
  assert.deepEqual([...elevenLabsVoiceMatches(flash, 'it', true, voices).keys()], ['it-flash'])
  assert.deepEqual([...elevenLabsVoiceMatches(multilingual, 'it', true, voices).keys()], ['it-v2'])
  assert.deepEqual([...elevenLabsVoiceMatches(flash, '', true, voices).keys()], ['it-flash', 'en-flash'])
  assert.equal(elevenLabsVoiceMatches({ id: 'eleven_flash_v2', label: 'English only' }, 'it', false, voices).size, 0)
  assert.ok(elevenLabsVoiceMatches(flash, '', false, voices).has('no-metadata'))
  assert.ok(elevenLabsLanguages(flash, voices).some(({ id }) => id === 'it'))
})

test('ElevenLabs model catalog preserves languages without treating a model-level flag as a voice restriction', () => {
  const [model] = parseElevenLabsModels([{ id: DEFAULT_ELEVENLABS_MODEL, label: 'Multilingual',
    languages: [{ id: 'pt-BR', label: 'Portuguese' }, { id: 'pt', label: 'Portuguese' }, null],
    servesProVoices: false
  }])
  assert.deepEqual(elevenLabsLanguages(model, []), [{ id: 'pt', label: 'Portuguese' }])
  const voice = { id: 'professional', label: 'Professional', verifiedLanguages: [{ language: 'pt', model: model.id }] }
  assert.equal(elevenLabsVoiceMatches(model, 'pt', true, [voice]).get(voice.id), true)
  const [saved] = parseElevenLabsModels([{ id: 'eleven_v3', label: 'Eleven v3' }])
  assert.ok(elevenLabsLanguages(saved, []).some(({ id }) => id === 'it'))
})
