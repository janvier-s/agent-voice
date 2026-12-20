import type { ElevenLabsLanguage, ElevenLabsModel, ElevenLabsVoice } from './protocol'

export const DEFAULT_ELEVENLABS_MODEL = 'eleven_multilingual_v2'
const languageNames = new Intl.DisplayNames(['en'], { type: 'language' })
export const elevenLabsLanguageLabel = (id: string): string => languageNames.of(id) ?? id
const languageFromCode = (id: string): ElevenLabsLanguage => ({ id, label: elevenLabsLanguageLabel(id) })
const multilingualV2 = 'en ja zh de hi fr ko pt it es id nl tr fil pl sv bg ro ar cs el fi hr ms sk da ta uk ru'
const flashV25 = `${multilingualV2} hu no vi`
const elevenV3 = 'af ar hy as ast az be bn bs bg my yue ca ceb ny hr cs da nl en et fil fi fr gl ka de el gu ha he hi hu is id ga it ja jv kn kk ky ko lv ln lt lb mk ms ml mt zh mi mr mn ne no oc or ps fa pl pt pa ro ru sr sd sk sl so es sw sv tg ta te th tr uk ur uz vi cy yo'

// Keep the initial choices usable before the account catalog is loaded.
const bundledLanguages = new Map([
  [DEFAULT_ELEVENLABS_MODEL, multilingualV2],
  ['eleven_flash_v2_5', flashV25], ['eleven_turbo_v2_5', flashV25],
  ['eleven_flash_v2', 'en'], ['eleven_turbo_v2', 'en'],
  ['eleven_v3', elevenV3], ['eleven_v3_conversational', elevenV3]
].map(([model, codes]) => [model, codes.split(' ').map(languageFromCode)] as const))

export const BUILTIN_ELEVENLABS_MODELS: ElevenLabsModel[] = [
  { id: DEFAULT_ELEVENLABS_MODEL, label: 'Eleven Multilingual v2' },
  { id: 'eleven_flash_v2_5', label: 'Eleven Flash v2.5' },
  { id: 'eleven_v3', label: 'Eleven v3' }
]
export const ELEVENLABS_MODELS_KEY = 'elevenLabsModels'

export function isElevenLabsModelId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

export function elevenLabsLanguageCode(value: unknown): string {
  if (typeof value !== 'string') return ''
  return /^([a-z]{2,3})(?:[-_][a-z0-9]+)*$/i.exec(value.trim())?.[1].toLowerCase() ?? ''
}

export function parseElevenLabsModels(value: unknown): ElevenLabsModel[] {
  if (!Array.isArray(value)) return []
  const models = new Map<string, ElevenLabsModel>()
  for (const row of value) {
    if (row && isElevenLabsModelId(row.id) && typeof row.label === 'string' && row.label.trim()) {
      const languages = new Map<string, ElevenLabsLanguage>()
      if (Array.isArray(row.languages)) {
        for (const language of row.languages) {
          const id = elevenLabsLanguageCode(language?.id)
          if (id && !languages.has(id)) {
            const label = typeof language?.label === 'string' ? language.label.trim() : ''
            languages.set(id, label ? { id, label } : languageFromCode(id))
          }
        }
      }
      const model: ElevenLabsModel = { id: row.id, label: row.label.trim() }
      if (languages.size) model.languages = [...languages.values()]
      models.set(row.id, model)
    }
  }
  return [...models.values()]
}

function supportedLanguages(model: ElevenLabsModel): ElevenLabsLanguage[] | undefined {
  return model.languages?.length ? model.languages : bundledLanguages.get(model.id)
}

export function elevenLabsLanguages(model: ElevenLabsModel, voices: ElevenLabsVoice[]): ElevenLabsLanguage[] {
  const known = supportedLanguages(model)
  if (known) return [...known].sort((a, b) => a.label.localeCompare(b.label))
  const codes = new Set(voices.flatMap((voice) => (voice.verifiedLanguages ?? [])
    .filter((entry) => entry.model === model.id)
    .map((entry) => elevenLabsLanguageCode(entry.language)).filter(Boolean)))
  return [...codes].map(languageFromCode).sort((a, b) => a.label.localeCompare(b.label))
}

/** Maps eligible voices to whether ElevenLabs verified them for this model and language. */
export function elevenLabsVoiceMatches(
  model: ElevenLabsModel, language: string, verifiedOnly: boolean, voices: ElevenLabsVoice[]
): Map<string, boolean> {
  const supported = supportedLanguages(model)
  const matches = new Map<string, boolean>()
  if (language && supported && !supported.some(({ id }) => id === language)) return matches
  for (const voice of voices) {
    // The catalog's model-level serves_pro_voices flag can be false alongside per-voice verifications.
    if (voice.unreadyModels?.includes(model.id)) continue
    const verifications = (voice.verifiedLanguages ?? []).map((entry) => ({ ...entry, language: elevenLabsLanguageCode(entry.language) }))
    const verified = verifications.some((entry) => entry.model === model.id && entry.language
      && (!language || entry.language === language)
      && (!supported || supported.some(({ id }) => id === entry.language)))
    const languageMatch = !language || elevenLabsLanguageCode(voice.language) === language
      || verifications.some((entry) => entry.language === language)
    if (verified || (!verifiedOnly && languageMatch)) matches.set(voice.id, verified)
  }
  return matches
}
