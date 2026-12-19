import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import * as P from './panel-progress.ts'
import type { PlaybackStatus } from './protocol.ts'

const lines = ['One two three four five six seven eight nine ten.', 'Short one.', 'Third sentence here.', 'Last.']
const play = (patch: Partial<PlaybackStatus> = {}): PlaybackStatus => ({ phase: 'playing', pid: 7, lines, sentence: 1, sentences: 4, ...patch })

/** Feeds statuses and draws like the panel does, keeping `shown` current. */
function draw(a: P.Anchor, now: number, wall = now): number {
  const v = P.overallProgress(a, now, wall)!
  a.shown = v
  return v
}

test('speed comes from the rate setting', () => {
  assert.equal(P.speedOf('+50%'), 1.5)
  assert.equal(P.speedOf('-25%'), 0.75)
  assert.equal(P.speedOf('nonsense'), 1)
})

test('without audio position the bar moves inside a sentence and stops short of the next', () => {
  let a = P.nextAnchor(P.NO_ANCHOR, play(), 1, 0)
  const ms = P.estimatedSentenceMs(lines[0], 1)
  assert.ok(ms > 3000 && ms < 5000, `ten words take about four seconds, got ${ms}`)
  const v0 = draw(a, 0)
  const v1 = draw(a, ms / 2)
  const v2 = draw(a, ms * 10)
  assert.equal(v0, 0)
  assert.ok(v1 > 0.1 && v1 < 0.15)
  assert.ok(v2 < 0.25, 'never reaches the next sentence start')
  assert.equal(v2, P.ESTIMATE_CAP / 4)
  a = P.nextAnchor(a, play({ sentence: 2 }), 1, ms * 10)
  assert.equal(draw(a, ms * 10), 0.25, 'the worker moves it to the next sentence')
})

test('faster speech moves the estimate faster', () => {
  assert.ok(P.estimatedSentenceMs(lines[0], 2) < P.estimatedSentenceMs(lines[0], 1))
  assert.ok(P.estimatedSentenceMs('Hi.', 1) >= 700)
})

test('real audio position wins and is interpolated with the tempo', () => {
  const a = P.nextAnchor(P.NO_ANCHOR, play({ sentence: 2, positionMs: 500, sentenceMs: 2000, tempo: 2, measuredAt: 10_000 } as unknown as Partial<PlaybackStatus>), 1, 0, 10_000)
  assert.ok(a.audio)
  // 250 ms of wall time at 2x is 500 ms of audio: 1000 of 2000 ms heard.
  assert.equal(draw(a, 250, 10_250), (1 + 0.5) / 4)
  assert.equal(draw(a, 5000, 15_000), 2 / 4, 'never beyond the sentence end')
})

test('paused freezes the bar and resume carries on from there', () => {
  let a = P.nextAnchor(P.NO_ANCHOR, play(), 1, 0)
  const before = draw(a, 1000)
  a = P.nextAnchor(a, play({ paused: true }), 1, 1000)
  assert.equal(draw(a, 1000), before)
  assert.equal(draw(a, 60_000), before, 'frozen while paused')
  a = P.nextAnchor(a, play(), 1, 60_000)
  assert.ok(Math.abs(draw(a, 60_000) - before) < 1e-9, 'resume starts where it froze')
  assert.ok(draw(a, 61_000) > before)
})

test('the bar never goes backwards, except on a seek or a new read', () => {
  let a = P.nextAnchor(P.NO_ANCHOR, play({ sentence: 2, sentences: 4, estimated: true }), 1, 0)
  const at = draw(a, 0)
  assert.equal(at, 0.25)
  // The estimated total grows: the raw value drops, the bar holds.
  a = P.nextAnchor(a, play({ sentence: 2, sentences: 8, estimated: true }), 1, 10)
  assert.equal(draw(a, 10), at)
  // A seek back to sentence 1 may move it back.
  a = P.nextAnchor(a, play({ sentence: 1, sentences: 8 }), 1, 20)
  assert.equal(draw(a, 20), 0)
  // A new read starts from zero.
  a = P.nextAnchor(a, play({ pid: 8, sentence: 3, sentences: 4 }), 1, 30)
  a.shown = 0.9
  a = P.nextAnchor(a, play({ pid: 9, sentence: 1, sentences: 4 }), 1, 40)
  assert.equal(draw(a, 40), 0)
})

test('a forward seek jumps ahead and idle clears the bar', () => {
  let a = P.nextAnchor(P.NO_ANCHOR, play(), 1, 0)
  draw(a, 100)
  a = P.nextAnchor(a, play({ sentence: 4 }), 1, 200)
  assert.equal(draw(a, 200), 0.75)
  a = P.nextAnchor(a, { phase: 'idle' }, 1, 300)
  assert.equal(P.overallProgress(a, 300), null)
})

test('unknown totals draw nothing rather than guess', () => {
  const a = P.nextAnchor(P.NO_ANCHOR, play({ sentences: null }), 1, 0)
  assert.equal(P.overallProgress(a, 500), null)
})

test('audio fields are read defensively', () => {
  assert.equal(P.audioPosition(play({ positionMs: 'x', sentenceMs: 1000, measuredAt: 1 } as unknown as PlaybackStatus)), null)
  assert.equal(P.audioPosition(play({ positionMs: 10, sentenceMs: 0, measuredAt: 1 } as unknown as PlaybackStatus)), null)
  assert.deepEqual(P.audioPosition(play({ positionMs: 10, sentenceMs: 100, measuredAt: 1 } as unknown as PlaybackStatus)), { positionMs: 10, sentenceMs: 100, tempo: 1, measuredAt: 1 })
})

test('the panel animates the bar with a transform, frame by frame, and steps under reduced motion', () => {
  const css = readFileSync(new URL('../panel/style.css', import.meta.url), 'utf8')
  assert.match(css, /\.progress-bar \{[^}]*transform: scaleX\(var\(--p, 0\)\)/)
  const ts = readFileSync(new URL('../panel/panel.ts', import.meta.url), 'utf8')
  assert.ok(ts.includes('requestAnimationFrame(paintProgress)'))
  assert.ok(ts.includes('if (reducedMotion()) progressTimer = setTimeout(paintProgress, 1000)'))
})

test('time reads m:ss and h:mm:ss', () => {
  assert.equal(P.clock(42_000), '0:42')
  assert.equal(P.clock(95_400), '1:35')
  assert.equal(P.clock(3_725_000), '1:02:05')
  assert.equal(P.clock(-5), '0:00')
})

test('elapsed and total time show only with a real position, and freeze while paused', () => {
  const clockFields = (elapsedMs: number, extra: Record<string, unknown> = {}) =>
    ({ elapsedMs, durationMs: 95_000, tempo: 1, measuredAt: 1_000_000, ...extra }) as unknown as Partial<PlaybackStatus>
  assert.equal(P.timeText(P.nextAnchor(P.NO_ANCHOR, play(), 1, 0), 0), null, 'no position: nothing')
  let a = P.nextAnchor(P.NO_ANCHOR, play(clockFields(42_000)), 1, 0, 1_000_000)
  assert.deepEqual(P.timeText(a, 1_000_000), { text: '0:42 / 1:35', spoken: '0:42 of 1:35, 0:53 remaining' })
  assert.equal(P.timeText(a, 1_003_000)!.text, '0:45 / 1:35', 'moves between updates')
  assert.equal(P.overallProgress(a, 0, 1_000_000), 42 / 95, 'the bar follows real time when the length is known')
  a = P.nextAnchor(a, play({ ...clockFields(45_000), paused: true }), 1, 3000, 1_003_000)
  assert.equal(P.timeText(a, 1_100_000)!.text, '0:45 / 1:35', 'frozen while paused')
  const open = P.nextAnchor(P.NO_ANCHOR, play(clockFields(10_000, { durationMs: undefined })), 1, 0, 1_000_000)
  assert.equal(P.timeText(open, 1_000_000)!.text, '0:10', 'length unknown: elapsed only')
})

test('the bar text shows a status word or the time, never sentence counts', () => {
  const ts = readFileSync(new URL('../panel/panel.ts', import.meta.url), 'utf8')
  assert.ok(ts.includes("const line = playerStatus || time?.text || ''"))
  assert.ok(ts.includes("setAttribute('aria-valuetext', text)"))
  const html = readFileSync(new URL('../panel/index.html', import.meta.url), 'utf8')
  assert.ok(html.includes('role="progressbar" aria-label="Reading progress"'))
})
