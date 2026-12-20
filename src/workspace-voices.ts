/**
 * A voice per workspace: which voices may be picked automatically, and the rows the Settings page
 * shows. The choices themselves are kept by voice/workspace_voices.py, so a reply finds its voice
 * even before the panel opens. No DOM or file access here, so it runs under `orca plugin test`.
 */
import { displayName, engineOf, voiceChoices, type Extra, type Option, type OptionGroup } from './panel-model.ts'
import type { WorkspaceVoice } from './protocol.ts'
import { VOICES, isElevenLabs, voiceLang, voicesForLanguage } from './voices.ts'

/** Voices besides the main one that may be picked automatically, even if some must download first. */
export const MIN_POOL = 2

type Gender = 'Male' | 'Female' | null
type Candidate = { id: string; gender: Gender }

/** macOS joke and robot voices: never picked automatically. */
const NOVELTY = new Set(['Albert', 'Bad News', 'Bahh', 'Bells', 'Boing', 'Bubbles', 'Cellos', 'Deranged', 'Fred', 'Good News',
  'Hysterical', 'Jester', 'Junior', 'Kathy', 'Organ', 'Pipe Organ', 'Ralph', 'Superstar', 'Trinoids', 'Whisper', 'Wobble', 'Zarvox'])
const SYSTEM_MALE = new Set(['Aaron', 'Daniel', 'Eddy', 'Grandpa', 'Reed', 'Rishi', 'Rocko', 'Thomas'])
const SYSTEM_FEMALE = new Set(['Flo', 'Grandma', 'Karen', 'Moira', 'Samantha', 'Sandy', 'Shelley', 'Tessa', 'Victoria'])

function genderOf(id: string): Gender {
  const known = VOICES.find((v) => v.id === id)
  if (known) return known.gender
  if (id.startsWith('kokoro:')) return id[8] === 'f' ? 'Female' : 'Male'
  const name = id.replace(/^system:/, '').replace(/\s*\(.*$/, '')
  return SYSTEM_MALE.has(name) ? 'Male' : SYSTEM_FEMALE.has(name) ? 'Female' : null
}

/** One of each gender in turn, starting with the one the main voice is not. */
function alternate(list: readonly Candidate[], main: Gender): Candidate[] {
  const first: Gender = main === 'Female' ? 'Male' : 'Female'
  const a = list.filter((v) => v.gender === first)
  const b = list.filter((v) => v.gender !== null && v.gender !== first)
  const turns = Array.from({ length: Math.max(a.length, b.length) }, (_, i) => [a[i], b[i]]).flat()
  return [...turns.filter((v): v is Candidate => !!v), ...list.filter((v) => v.gender === null)]
}

const sameSpeaker = (a: string, b: string) => a.replace('Multilingual', '') === b.replace('Multilingual', '')

/**
 * Voices to give to workspaces, best first: same engine and language as the main voice, the ones
 * already on this computer, male and female in turn. Voices that must download are added only to
 * reach MIN_POOL. Null while the engine's voices are not known yet.
 */
export function autoPool(main: string, extras: readonly Extra[], ready: (voice: string) => boolean): string[] | null {
  const engine = engineOf(main, extras)
  if (engine === 'elevenlabs') return [] // Cloud voices are assigned explicitly.
  const listed = engine === 'kokoro' || engine === 'system'
  const own = extras.filter((v) => v.engine !== 'elevenlabs').filter((v) => v.engine === engine)
  if (listed && !own.length) return null
  const lang = own.find((v) => v.id === main)?.lang ?? (engine === 'kokoro' ? (main[7] === 'b' ? 'en-GB' : 'en-US') : voiceLang(main))
  const all = listed
    ? own.filter((v) => !NOVELTY.has(v.label)).map((v) => ({ id: v.id, lang: v.lang }))
    : [...new Set(VOICES.map((v) => v.lang))].flatMap((code) => voicesForLanguage(code)).filter((v) => engineOf(v.id) === engine)
  const pick = (test: (code: string) => boolean) =>
    alternate(all.filter((v) => test(v.lang) && !sameSpeaker(v.id, main)).map((v) => ({ id: v.id, gender: genderOf(v.id) })), genderOf(main))
  // The same language from another country only when its own has too few voices.
  const exact = pick((code) => code === lang)
  const near = exact.length < MIN_POOL ? pick((code) => code !== lang && code.split('-')[0] === lang.split('-')[0]) : []
  const voices = [...exact, ...near].map((v) => v.id)
  const here = voices.filter(ready)
  return [...here, ...voices.filter((v) => !here.includes(v)).slice(0, Math.max(0, MIN_POOL - here.length))]
}

/** Workspace rows from `.voice-workspaces.json`, only the workspaces Orca lists now. */
export function parseWorkspaceVoices(value: unknown): WorkspaceVoice[] {
  const data = value && typeof value === 'object' ? (value as { roots?: unknown; workspaces?: unknown }) : {}
  const names = new Map((Array.isArray(data.roots) ? data.roots : [])
    .filter((r): r is { path: string; name?: unknown } => typeof r?.path === 'string').map((r) => [r.path, String(r.name ?? '')]))
  return Object.entries((data.workspaces && typeof data.workspaces === 'object' ? data.workspaces : {}) as Record<string, Record<string, unknown> | null>)
    .filter(([path, row]) => names.has(path) && !!row)
    .map(([path, row]) => ({
      path,
      name: names.get(path) || String(row!.name ?? '') || path.split(/[\\/]/).filter(Boolean).pop() || path,
      voice: typeof row!.voice === 'string' ? row!.voice : '',
      auto: row!.auto !== false
    }))
}

export type WorkspaceRow = { path: string; name: string; value: string; groups: OptionGroup[] }

/** What each workspace's list offers: automatic, the main voice, favourites, then the engine's voices. */
export function workspaceRows(
  rows: readonly WorkspaceVoice[], main: string, language: string, quick: readonly Option[], extras: readonly Extra[],
  matches?: ReadonlyMap<string, boolean>
): WorkspaceRow[] {
  const engine = engineOf(main, extras)
  const eligible = matches ? extras.filter((voice) => voice.engine !== 'elevenlabs' || matches.has(voice.id)) : extras
  const voices = voiceChoices(engine, language, eligible)
  const favourites = quick.filter((q) => (!matches || !isElevenLabs(q.value) || matches.has(q.value))
    && !voices.some((g) => g.options.some((o) => o.value === q.value)))
  const cloud = engine === 'elevenlabs' ? [] : voiceChoices('elevenlabs', '', eligible)
  const shared = [...(favourites.length ? [{ label: 'Favourites', options: [...favourites] }] : []),
    ...voices, ...cloud.map((group) => ({ ...group, label: 'ElevenLabs (online)' }))]
  return rows.map((row) => {
    const value = row.auto ? 'auto' : row.voice || 'main'
    const name = row.auto ? (row.voice ? displayName(row.voice, extras) : 'Main voice') : ''
    const top: Option[] = [{ value: 'auto', label: name ? `${name} (auto)` : 'Automatic' }, { value: 'main', label: `Main voice: ${displayName(main, extras)}` }]
    const listed = [...top, ...shared.flatMap((g) => g.options)].some((o) => o.value === value)
    if (!listed) top.push({ value, label: displayName(value, extras) })
    return { path: row.path, name: row.name, value, groups: [{ label: null, options: top }, ...shared] }
  })
}
