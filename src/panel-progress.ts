/**
 * Smooth progress for the player bar. The worker publishes the sentence being read a few times a
 * second; between updates the panel moves the bar on its own:
 * - from the real audio position when the player publishes it (`positionMs`, `sentenceMs`,
 *   `tempo`, `measuredAt`, all optional and absent for engines that cannot tell);
 * - otherwise from an estimate of the sentence's length (its word count and the speed), held just
 *   short of the next sentence's start until the worker moves on.
 * It freezes while paused and only moves backwards on a seek or a new read.
 */
import type { PlaybackStatus } from './protocol.ts'

/** Real audio position, when the player publishes it. Not in the protocol yet: read defensively. */
export type AudioPosition = { positionMs: number; sentenceMs: number; tempo: number; measuredAt: number }

export function audioPosition(playback: PlaybackStatus): AudioPosition | null {
  const p = playback as PlaybackStatus & Partial<Record<keyof AudioPosition, unknown>>
  const ok = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
  if (!ok(p.positionMs) || !ok(p.sentenceMs) || p.sentenceMs <= 0 || !ok(p.measuredAt)) return null
  const tempo = ok(p.tempo) && p.tempo > 0 ? p.tempo : 1
  return { positionMs: Math.max(0, p.positionMs), sentenceMs: p.sentenceMs, tempo, measuredAt: p.measuredAt }
}

/** Position in the whole read, when the player publishes it: `elapsedMs` heard so far and the
 *  read's `durationMs` (absent until every sentence is made), both at 1x audio time. */
export type AudioClock = { elapsedMs: number; durationMs: number | null; tempo: number; measuredAt: number }

export function audioClock(playback: PlaybackStatus): AudioClock | null {
  const p = playback as PlaybackStatus & Partial<Record<'elapsedMs' | 'durationMs' | 'tempo' | 'measuredAt', unknown>>
  const ok = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
  if (!ok(p.elapsedMs) || !ok(p.measuredAt)) return null
  const tempo = ok(p.tempo) && p.tempo > 0 ? p.tempo : 1
  const durationMs = ok(p.durationMs) && p.durationMs > 0 ? p.durationMs : null
  return { elapsedMs: Math.max(0, p.elapsedMs), durationMs, tempo, measuredAt: p.measuredAt }
}

/** `m:ss`, or `h:mm:ss` from an hour. */
export function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const sec = String(total % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}

/** Words per second at 1x, a typical neural voice pace. */
const WORDS_PER_SECOND = 2.6
/** An estimate never reaches the next sentence's start; the worker moves the bar there. */
export const ESTIMATE_CAP = 0.92

export function estimatedSentenceMs(line: string | undefined, speed: number): number {
  const words = (line ?? '').trim().split(/\s+/).filter(Boolean).length
  return Math.max(700, ((words || 1) / (WORDS_PER_SECOND * (speed > 0 ? speed : 1))) * 1000)
}

/** Speed multiplier from a rate such as `+50%` or `-25%`. */
export function speedOf(rate: string): number {
  const m = /^([+-]\d+)%$/.exec(rate)
  return m ? Math.max(0.1, 1 + Number(m[1]) / 100) : 1
}

export type Anchor = {
  pid: number | null
  /** One based. */
  sentence: number
  total: number | null
  paused: boolean
  /** Local clock (ms) when this sentence was first seen, adjusted on resume. */
  startedAt: number
  estimateMs: number
  audio: AudioPosition | null
  clock: AudioClock | null
  /** Elapsed ms when paused. */
  frozenElapsed: number
  /** Last elapsed ms shown, for the no-backwards rule. */
  shownElapsed: number
  /** Fraction of the sentence when paused. */
  frozen: number
  /** Last fraction of the whole read shown, for the no-backwards rule. */
  shown: number
}

export const NO_ANCHOR: Anchor = { pid: null, sentence: 0, total: null, paused: false, startedAt: 0, estimateMs: 1000, audio: null, clock: null, frozenElapsed: 0, shownElapsed: 0, frozen: 0, shown: 0 }

/** Fraction (0 to 1) of the current sentence heard at local time `now`. */
export function sentenceFraction(a: Anchor, now: number, wallNow = now): number {
  if (a.paused) return a.frozen
  if (a.audio) {
    const heard = a.audio.positionMs + Math.max(0, wallNow - a.audio.measuredAt) * a.audio.tempo
    return Math.min(1, Math.max(0, heard / a.audio.sentenceMs))
  }
  return Math.min(ESTIMATE_CAP, Math.max(0, (now - a.startedAt) / a.estimateMs))
}

/** Takes a new status from the worker. `now` is the panel's clock, `wallNow` is Date.now(). */
export function nextAnchor(prev: Anchor, playback: PlaybackStatus, speed: number, now: number, wallNow = now): Anchor {
  if (playback.phase !== 'playing') return NO_ANCHOR
  const pid = playback.pid ?? null
  const sentence = Math.max(1, playback.sentence ?? 1)
  const total = playback.sentences ?? null
  const paused = !!playback.paused
  const audio = audioPosition(playback)
  const clockNow = audioClock(playback)
  const line = playback.lines?.[sentence - 1]
  const newRead = pid !== prev.pid
  const moved = newRead || sentence !== prev.sentence
  const estimateMs = estimatedSentenceMs(line, speed)
  let next: Anchor
  if (moved) {
    next = { pid, sentence, total, paused, startedAt: now, estimateMs, audio, clock: clockNow, frozenElapsed: 0, shownElapsed: newRead ? 0 : prev.shownElapsed, frozen: 0, shown: newRead ? 0 : prev.shown }
    if (paused) next.frozen = audio ? Math.min(1, audio.positionMs / audio.sentenceMs) : 0
  } else {
    next = { ...prev, total, audio, clock: clockNow, estimateMs, paused }
    if (paused && !prev.paused) next.frozen = sentenceFraction(prev, now, wallNow)
    else if (paused && audio) next.frozen = Math.min(1, audio.positionMs / audio.sentenceMs)
    // Resuming an estimate carries on from where it froze.
    if (!paused && prev.paused) next.startedAt = now - prev.frozen * estimateMs
  }
  // While paused the player's own numbers are exact (measured at the pause): no interpolation.
  if (paused && next.clock) next.frozenElapsed = Math.max(next.shownElapsed, next.clock.elapsedMs)
  // A seek backwards (same read, earlier sentence) may move the bar back; nothing else may.
  if (!newRead && sentence < prev.sentence) {
    next.shown = 0
    next.shownElapsed = 0
  }
  return next
}

/** Milliseconds heard in the whole read at `wallNow`, or null when the player does not say. */
export function elapsedOf(a: Anchor, wallNow: number): number | null {
  if (!a.clock) return null
  if (a.paused) return a.frozenElapsed
  const heard = a.clock.elapsedMs + Math.max(0, wallNow - a.clock.measuredAt) * a.clock.tempo
  const capped = a.clock.durationMs ? Math.min(heard, a.clock.durationMs) : heard
  return Math.max(a.shownElapsed, capped)
}

/** `0:42 / 1:35` with a known length, `0:42` without, nothing without a real position. */
export function timeText(a: Anchor, wallNow: number): { text: string; spoken: string } | null {
  const elapsed = elapsedOf(a, wallNow)
  if (elapsed === null) return null
  const duration = a.clock?.durationMs ?? null
  if (!duration) return { text: clock(elapsed), spoken: `${clock(elapsed)} elapsed` }
  return { text: `${clock(elapsed)} / ${clock(duration)}`, spoken: `${clock(elapsed)} of ${clock(duration)}, ${clock(duration - elapsed)} remaining` }
}

/** Fraction of the whole read to draw at `now`, or null when the length is unknown. */
export function overallProgress(a: Anchor, now: number, wallNow = now): number | null {
  if (a.clock?.durationMs) {
    const elapsed = elapsedOf(a, wallNow) ?? 0
    return Math.max(a.shown, Math.min(1, elapsed / a.clock.durationMs))
  }
  if (!a.total || a.pid === null && a.sentence === 0) return null
  const raw = Math.min(1, (a.sentence - 1 + sentenceFraction(a, now, wallNow)) / a.total)
  return Math.max(a.shown, raw)
}
