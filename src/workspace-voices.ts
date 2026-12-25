/**
 * A voice per workspace: which voices may be picked automatically, and the rows the Settings page
 * shows. The choices themselves are kept by voice/workspace_voices.py, so a reply finds its voice
 * even before the panel opens. No DOM or file access here, so it runs under `orca plugin test`.
 */
import { displayName, engineOf, voiceChoices, type Extra, type Option, type OptionGroup } from './panel-model.ts'
import type { WorkspaceVoice } from './protocol.ts'
import { VOICES, voiceGender, voiceLang, voicesForLanguage } from './voices.ts'

/** Voices besides the main one that may be picked automatically, even if some must download first. */
export const MIN_POOL = 2

type Gender = 'Male' | 'Female' | null
type Candidate = { id: string; gender: Gender }

/** macOS joke and robot voices: never picked automatically. */
const NOVELTY = new Set(['Albert', 'Bad News', 'Bahh', 'Bells', 'Boing', 'Bubbles', 'Cellos', 'Deranged', 'Fred', 'Good News',
  'Hysterical', 'Jester', 'Junior', 'Kathy', 'Organ', 'Pipe Organ', 'Ralph', 'Superstar', 'Trinoids', 'Whisper', 'Wobble', 'Zarvox'])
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
export function autoPool(
  main: string, extras: readonly Extra[], ready: (voice: string) => boolean, disabled: readonly string[] = []
): string[] | null {
  const engine = engineOf(main, extras)
  const listed = engine === 'kokoro' || engine === 'neutts' || engine === 'system'
  const own = extras.filter((v) => v.engine === engine)
  if (listed && !own.length) return null
  const lang = own.find((v) => v.id === main)?.lang ?? voiceLang(main)
  const all = listed
    ? own.filter((v) => !NOVELTY.has(v.label) && !disabled.includes(v.id)).map((v) => ({ id: v.id, lang: v.lang }))
    : [
      ...[...new Set(VOICES.map((v) => v.lang))].flatMap((code) => voicesForLanguage(code, true, disabled))
        .filter((v) => engineOf(v.id) === engine),
      ...own.filter((v) => !disabled.includes(v.id))
    ]
  const pick = (test: (code: string) => boolean) =>
    alternate(all.filter((v) => test(v.lang) && !sameSpeaker(v.id, main)).map((v) => ({ id: v.id, gender: voiceGender(v.id) })), voiceGender(main))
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
  disabled: readonly string[] = []
): WorkspaceRow[] {
  const voices = voiceChoices(engineOf(main, extras), language, extras, disabled)
  const favourites = quick.filter((q) => !voices.some((g) => g.options.some((o) => o.value === q.value)))
  const shared = [...(favourites.length ? [{ label: 'Favourites', options: [...favourites] }] : []), ...voices]
  return rows.map((row) => {
    const value = row.auto ? 'auto' : row.voice || 'main'
    const name = row.auto ? (row.voice ? displayName(row.voice, extras) : 'Main voice') : ''
    const top: Option[] = [{ value: 'auto', label: name ? `${name} (auto)` : 'Automatic' }, { value: 'main', label: `Main voice: ${displayName(main, extras)}` }]
    const listed = [...top, ...shared.flatMap((g) => g.options)].some((o) => o.value === value)
    if (!listed) top.push({
      value,
      label: disabled.includes(value) ? `${displayName(value, extras)} (disabled)` : displayName(value, extras),
      disabled: disabled.includes(value)
    })
    return { path: row.path, name: row.name, value, groups: [{ label: null, options: top }, ...shared] }
  })
}
