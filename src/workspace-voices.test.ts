import assert from 'node:assert/strict'
import test from 'node:test'
import { autoPool, parseWorkspaceVoices, workspaceRows } from './workspace-voices.ts'
import { DEFAULT_VOICE, VOICES } from './voices.ts'

const none = () => false
const gender = (id: string) => VOICES.find((v) => v.id === id)?.gender

test('automatic voices keep the engine and language, and prefer downloaded ones', () => {
  const main = 'piper:en_US-hfc_male-medium'
  const have = new Set(['piper:en_US-ryan-high', 'piper:en_US-lessac-medium', 'piper:en_US-amy-medium', main, 'piper:de_DE-thorsten-high'])
  assert.deepEqual(autoPool(main, [], (v) => have.has(v)), ['piper:en_US-lessac-medium', 'piper:en_US-ryan-high', 'piper:en_US-amy-medium'])
  // One here: only one more is offered, never the whole list.
  const one = autoPool(main, [], (v) => v === 'piper:en_US-lessac-medium')!
  assert.equal(one.length, 2)
  assert.equal(one[0], 'piper:en_US-lessac-medium')
})

test('male and female voices take turns, starting with the one the main voice is not', () => {
  const pool = autoPool('en-US-AndrewMultilingualNeural', [], () => true)!
  assert.deepEqual(pool.slice(0, 3).map(gender), ['Female', 'Male', 'Female'])
  assert.ok(pool.every((v) => v.startsWith('en-US-') && !v.includes('Andrew')))
  assert.equal(autoPool('en-US-AndrewNeural', [], () => true)!.some((v) => v.includes('Andrew')), false)
  assert.equal(gender(autoPool('piper:en_US-lessac-medium', [], none)![0]), 'Male')
})

test('a language with one voice borrows from another country, or offers nothing', () => {
  assert.deepEqual(autoPool('piper:es_ES-davefx-medium', [], none), ['piper:es_MX-ald-medium'])
  assert.deepEqual(autoPool('piper:ko_KR-kss-medium', [], none), [])
})

test('Kokoro and system voices come from the discovered list', () => {
  const kokoro = ['af_heart', 'af_bella', 'am_michael', 'bf_emma'].map((id) => ({ id: `kokoro:${id}`, label: id, lang: id[0] === 'a' ? 'en-US' : 'en-GB', engine: 'kokoro' as const }))
  assert.equal(autoPool('kokoro:af_heart', [], () => true), null) // not discovered yet: keep what is saved
  assert.deepEqual(autoPool('kokoro:af_heart', kokoro, () => true), ['kokoro:am_michael', 'kokoro:af_bella'])
  const system = ['Albert', 'Samantha', 'Zarvox', 'Fiona', 'Reed (English (US))'].map((id) => ({ id: `system:${id}`, label: id, lang: 'en-US', engine: 'system' as const }))
  assert.deepEqual(autoPool('system:Samantha', system, () => true), ['system:Reed (English (US))', 'system:Fiona'])
  const neutts = [
    { id: 'neutts:amelia', label: 'Amelia', lang: 'en-US', engine: 'neutts' as const },
    { id: 'neutts:oscar', label: 'Oscar', lang: 'en-US', engine: 'neutts' as const }
  ]
  assert.equal(autoPool('neutts:amelia', [], () => true), null)
  assert.deepEqual(autoPool('neutts:amelia', neutts, () => true), ['neutts:oscar'])
})

test('only workspaces Orca lists are shown, and bad files give none', () => {
  const rows = parseWorkspaceVoices({
    roots: [{ path: '/w/a', name: 'Renamed' }, { path: '/w/b' }],
    workspaces: { '/w/a': { name: 'Old', voice: '', auto: true }, '/w/b': { name: '', voice: 'piper:x', auto: false }, '/w/gone': { name: 'Gone', voice: '' } }
  })
  assert.deepEqual(rows, [{ path: '/w/a', name: 'Renamed', voice: '', auto: true }, { path: '/w/b', name: 'b', voice: 'piper:x', auto: false }])
  for (const bad of [null, 3, {}, { roots: 'x', workspaces: null }]) assert.deepEqual(parseWorkspaceVoices(bad), [])
})

test('each row offers automatic, the main voice, favourites and the voices of the engine', () => {
  const main = 'piper:en_US-hfc_male-medium'
  const rows = workspaceRows([
    { path: '/a', name: 'a', voice: '', auto: true },
    { path: '/b', name: 'b', voice: 'piper:en_US-lessac-medium', auto: true },
    { path: '/c', name: 'c', voice: '', auto: false },
    { path: '/d', name: 'd', voice: 'en-GB-SoniaNeural', auto: false }
  ], main, 'en-US', [{ value: 'kokoro:af_heart', label: 'Heart' }, { value: main, label: 'HFC' }], [])
  assert.deepEqual(rows.map((r) => r.value), ['auto', 'auto', 'main', 'en-GB-SoniaNeural'])
  assert.deepEqual(rows[1].groups[0].options.map((o) => o.label), ['Lessac (auto)', 'Main voice: HFC'])
  assert.deepEqual(rows[1].groups.map((g) => g.label), [null, 'Favourites', 'Male', 'Female'])
  assert.deepEqual(rows[1].groups[1].options, [{ value: 'kokoro:af_heart', label: 'Heart' }]) // a listed favourite is not repeated
  for (const row of rows) assert.ok(row.groups.flatMap((g) => g.options).some((o) => o.value === row.value))
  assert.equal(rows[0].groups[0].options[0].label, 'Main voice (auto)')
})
