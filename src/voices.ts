// Curated voices and playback options. Local Piper voices ("piper:" ids) work offline and start
// instantly; Microsoft Edge neural voices are online and can be throttled (Piper is the fallback).
export type VoiceInfo = {
  id: string
  lang: string
  label: string
  gender: 'Male' | 'Female'
  /** Shown first in its lists, above a divider. */
  featured?: boolean
}

export type VoiceGender = 'Male' | 'Female'

export const PIPER_PREFIX = 'piper:'
export const DEFAULT_VOICE = 'piper:en_US-hfc_male-medium'

export function isLocal(voiceId: string): boolean {
  return voiceId.startsWith(PIPER_PREFIX)
}

/** Pseudo-language listing every multilingual voice, whatever its home locale. */
export const MULTILINGUAL = 'multilingual'

export const LANGUAGES: readonly { code: string; label: string }[] = [
  { code: MULTILINGUAL, label: 'Multilingual • Edge' },
  { code: 'en-US', label: 'English (US)' },
  { code: 'en-GB', label: 'English (UK)' },
  { code: 'en-AU', label: 'English (Australia)' },
  { code: 'fr-FR', label: 'French (France)' },
  { code: 'fr-CA', label: 'French (Canada)' },
  { code: 'es-ES', label: 'Spanish (Spain)' },
  { code: 'es-MX', label: 'Spanish (Mexico)' },
  { code: 'de-DE', label: 'German (Germany)' },
  { code: 'it-IT', label: 'Italian (Italy)' },
  { code: 'pt-BR', label: 'Portuguese (Brazil)' },
  { code: 'pt-PT', label: 'Portuguese (Portugal)' },
  { code: 'nl-NL', label: 'Dutch (Netherlands)' },
  { code: 'pl-PL', label: 'Polish (Poland)' },
  { code: 'ru-RU', label: 'Russian (Russia)' },
  { code: 'ja-JP', label: 'Japanese (Japan)' },
  { code: 'zh-CN', label: 'Chinese (Simplified)' },
  { code: 'ko-KR', label: 'Korean (Korea)' },
  { code: 'ar-SA', label: 'Arabic (Saudi Arabia)' },
  { code: 'hi-IN', label: 'Hindi (India)' },
  { code: 'tr-TR', label: 'Turkish (Türkiye)' },
  { code: 'sv-SE', label: 'Swedish (Sweden)' },
]

export const VOICES: readonly VoiceInfo[] = [
  // Local Piper voices: offline, start instantly, downloaded once (about 60-120 MB each).
  // English (US): the user's ranking. Featured voices sit above a divider; then female, then male.
  { id: 'en-US-AndrewMultilingualNeural', lang: 'en-US', label: 'Andrew', gender: 'Male', featured: true },
  { id: 'en-US-AvaMultilingualNeural', lang: 'en-US', label: 'Ava', gender: 'Female', featured: true },
  { id: 'en-US-AriaNeural', lang: 'en-US', label: 'Aria', gender: 'Female' },
  { id: 'en-US-EmmaMultilingualNeural', lang: 'en-US', label: 'Emma', gender: 'Female' },
  { id: 'en-US-JennyNeural', lang: 'en-US', label: 'Jenny', gender: 'Female' },
  { id: 'piper:en_US-lessac-medium', lang: 'en-US', label: 'Lessac', gender: 'Female' },
  { id: 'piper:en_US-kristin-medium', lang: 'en-US', label: 'Kristin', gender: 'Female' },
  { id: 'piper:en_US-amy-medium', lang: 'en-US', label: 'Amy', gender: 'Female' },
  { id: 'en-US-BrianMultilingualNeural', lang: 'en-US', label: 'Brian', gender: 'Male' },
  { id: 'piper:en_US-hfc_male-medium', lang: 'en-US', label: 'HFC', gender: 'Male' },
  { id: 'en-US-ChristopherNeural', lang: 'en-US', label: 'Christopher', gender: 'Male' },
  { id: 'en-US-GuyNeural', lang: 'en-US', label: 'Guy', gender: 'Male' },
  { id: 'piper:en_US-ryan-high', lang: 'en-US', label: 'Ryan', gender: 'Male' },
  { id: 'piper:en_US-joe-medium', lang: 'en-US', label: 'Joe', gender: 'Male' },
  { id: 'piper:en_GB-alan-medium', lang: 'en-GB', label: 'Alan', gender: 'Male' },
  { id: 'piper:en_GB-cori-high', lang: 'en-GB', label: 'Cori', gender: 'Female' },
  { id: 'piper:en_GB-jenny_dioco-medium', lang: 'en-GB', label: 'Jenny', gender: 'Female' },
  { id: 'piper:en_GB-northern_english_male-medium', lang: 'en-GB', label: 'Northern English', gender: 'Male' },
  { id: 'piper:fr_FR-siwis-medium', lang: 'fr-FR', label: 'Siwis', gender: 'Female' },
  { id: 'piper:fr_FR-tom-medium', lang: 'fr-FR', label: 'Tom', gender: 'Male' },
  { id: 'piper:es_ES-davefx-medium', lang: 'es-ES', label: 'Davefx', gender: 'Male' },
  { id: 'piper:es_MX-ald-medium', lang: 'es-MX', label: 'Ald', gender: 'Male' },
  { id: 'piper:de_DE-thorsten-high', lang: 'de-DE', label: 'Thorsten', gender: 'Male' },
  { id: 'piper:de_DE-kerstin-medium', lang: 'de-DE', label: 'Kerstin', gender: 'Female' },
  { id: 'piper:it_IT-paola-medium', lang: 'it-IT', label: 'Paola', gender: 'Female' },
  { id: 'piper:pt_BR-faber-medium', lang: 'pt-BR', label: 'Faber', gender: 'Male' },
  { id: 'piper:pt_PT-tugão-medium', lang: 'pt-PT', label: 'Tugão', gender: 'Male' },
  { id: 'piper:nl_NL-pim-medium', lang: 'nl-NL', label: 'Pim', gender: 'Male' },
  { id: 'piper:pl_PL-gosia-medium', lang: 'pl-PL', label: 'Gosia', gender: 'Female' },
  { id: 'piper:pl_PL-darkman-medium', lang: 'pl-PL', label: 'Darkman', gender: 'Male' },
  { id: 'piper:ru_RU-irina-medium', lang: 'ru-RU', label: 'Irina', gender: 'Female' },
  { id: 'piper:ru_RU-denis-medium', lang: 'ru-RU', label: 'Denis', gender: 'Male' },
  { id: 'piper:zh_CN-huayan-medium', lang: 'zh-CN', label: 'Huayan', gender: 'Female' },
  { id: 'piper:ko_KR-kss-medium', lang: 'ko-KR', label: 'KSS', gender: 'Female' },
  { id: 'piper:ar_JO-kareem-medium', lang: 'ar-SA', label: 'Kareem (Jordan)', gender: 'Male' },
  { id: 'piper:hi_IN-pratham-medium', lang: 'hi-IN', label: 'Pratham', gender: 'Male' },
  { id: 'piper:hi_IN-priyamvada-medium', lang: 'hi-IN', label: 'Priyamvada', gender: 'Female' },
  { id: 'piper:tr_TR-dfki-medium', lang: 'tr-TR', label: 'DFKI', gender: 'Male' },
  { id: 'piper:sv_SE-nst-medium', lang: 'sv-SE', label: 'NST', gender: 'Male' },
  { id: 'piper:sv_SE-lisa-medium', lang: 'sv-SE', label: 'Lisa', gender: 'Female' },
  // Microsoft Edge voices: online.
  { id: 'en-GB-LibbyNeural', lang: 'en-GB', label: 'Libby', gender: 'Female' },
  { id: 'en-GB-MaisieNeural', lang: 'en-GB', label: 'Maisie', gender: 'Female' },
  { id: 'en-GB-RyanNeural', lang: 'en-GB', label: 'Ryan', gender: 'Male' },
  { id: 'en-GB-SoniaNeural', lang: 'en-GB', label: 'Sonia', gender: 'Female' },
  { id: 'en-GB-ThomasNeural', lang: 'en-GB', label: 'Thomas', gender: 'Male' },
  { id: 'en-AU-NatashaNeural', lang: 'en-AU', label: 'Natasha', gender: 'Female' },
  { id: 'en-AU-WilliamMultilingualNeural', lang: 'en-AU', label: 'William', gender: 'Male' },
  { id: 'fr-FR-DeniseNeural', lang: 'fr-FR', label: 'Denise', gender: 'Female' },
  { id: 'fr-FR-EloiseNeural', lang: 'fr-FR', label: 'Eloise', gender: 'Female' },
  { id: 'fr-FR-HenriNeural', lang: 'fr-FR', label: 'Henri', gender: 'Male' },
  { id: 'fr-FR-RemyMultilingualNeural', lang: 'fr-FR', label: 'Remy', gender: 'Male' },
  { id: 'fr-FR-VivienneMultilingualNeural', lang: 'fr-FR', label: 'Vivienne', gender: 'Female' },
  { id: 'fr-CA-AntoineNeural', lang: 'fr-CA', label: 'Antoine', gender: 'Male' },
  { id: 'fr-CA-SylvieNeural', lang: 'fr-CA', label: 'Sylvie', gender: 'Female' },
  { id: 'fr-CA-ThierryNeural', lang: 'fr-CA', label: 'Thierry', gender: 'Male' },
  { id: 'es-ES-AlvaroNeural', lang: 'es-ES', label: 'Alvaro', gender: 'Male' },
  { id: 'es-ES-ElviraNeural', lang: 'es-ES', label: 'Elvira', gender: 'Female' },
  { id: 'es-MX-DaliaNeural', lang: 'es-MX', label: 'Dalia', gender: 'Female' },
  { id: 'es-MX-JorgeNeural', lang: 'es-MX', label: 'Jorge', gender: 'Male' },
  { id: 'de-DE-AmalaNeural', lang: 'de-DE', label: 'Amala', gender: 'Female' },
  { id: 'de-DE-ConradNeural', lang: 'de-DE', label: 'Conrad', gender: 'Male' },
  { id: 'de-DE-FlorianMultilingualNeural', lang: 'de-DE', label: 'Florian', gender: 'Male' },
  { id: 'de-DE-KatjaNeural', lang: 'de-DE', label: 'Katja', gender: 'Female' },
  { id: 'de-DE-SeraphinaMultilingualNeural', lang: 'de-DE', label: 'Seraphina', gender: 'Female' },
  { id: 'it-IT-DiegoNeural', lang: 'it-IT', label: 'Diego', gender: 'Male' },
  { id: 'it-IT-ElsaNeural', lang: 'it-IT', label: 'Elsa', gender: 'Female' },
  { id: 'it-IT-GiuseppeMultilingualNeural', lang: 'it-IT', label: 'Giuseppe', gender: 'Male' },
  { id: 'it-IT-IsabellaNeural', lang: 'it-IT', label: 'Isabella', gender: 'Female' },
  { id: 'pt-BR-AntonioNeural', lang: 'pt-BR', label: 'Antonio', gender: 'Male' },
  { id: 'pt-BR-FranciscaNeural', lang: 'pt-BR', label: 'Francisca', gender: 'Female' },
  { id: 'pt-BR-ThalitaMultilingualNeural', lang: 'pt-BR', label: 'Thalita', gender: 'Female' },
  { id: 'pt-PT-DuarteNeural', lang: 'pt-PT', label: 'Duarte', gender: 'Male' },
  { id: 'pt-PT-RaquelNeural', lang: 'pt-PT', label: 'Raquel', gender: 'Female' },
  { id: 'nl-NL-ColetteNeural', lang: 'nl-NL', label: 'Colette', gender: 'Female' },
  { id: 'nl-NL-FennaNeural', lang: 'nl-NL', label: 'Fenna', gender: 'Female' },
  { id: 'nl-NL-MaartenNeural', lang: 'nl-NL', label: 'Maarten', gender: 'Male' },
  { id: 'pl-PL-MarekNeural', lang: 'pl-PL', label: 'Marek', gender: 'Male' },
  { id: 'pl-PL-ZofiaNeural', lang: 'pl-PL', label: 'Zofia', gender: 'Female' },
  { id: 'ru-RU-DmitryNeural', lang: 'ru-RU', label: 'Dmitry', gender: 'Male' },
  { id: 'ru-RU-SvetlanaNeural', lang: 'ru-RU', label: 'Svetlana', gender: 'Female' },
  { id: 'ja-JP-KeitaNeural', lang: 'ja-JP', label: 'Keita', gender: 'Male' },
  { id: 'ja-JP-NanamiNeural', lang: 'ja-JP', label: 'Nanami', gender: 'Female' },
  { id: 'zh-CN-XiaoxiaoNeural', lang: 'zh-CN', label: 'Xiaoxiao', gender: 'Female' },
  { id: 'zh-CN-YunxiNeural', lang: 'zh-CN', label: 'Yunxi', gender: 'Male' },
  { id: 'ko-KR-HyunsuMultilingualNeural', lang: 'ko-KR', label: 'Hyunsu', gender: 'Male' },
  { id: 'ko-KR-InJoonNeural', lang: 'ko-KR', label: 'InJoon', gender: 'Male' },
  { id: 'ko-KR-SunHiNeural', lang: 'ko-KR', label: 'SunHi', gender: 'Female' },
  { id: 'ar-SA-HamedNeural', lang: 'ar-SA', label: 'Hamed', gender: 'Male' },
  { id: 'ar-SA-ZariyahNeural', lang: 'ar-SA', label: 'Zariyah', gender: 'Female' },
  { id: 'hi-IN-MadhurNeural', lang: 'hi-IN', label: 'Madhur', gender: 'Male' },
  { id: 'hi-IN-SwaraNeural', lang: 'hi-IN', label: 'Swara', gender: 'Female' },
  { id: 'tr-TR-AhmetNeural', lang: 'tr-TR', label: 'Ahmet', gender: 'Male' },
  { id: 'tr-TR-EmelNeural', lang: 'tr-TR', label: 'Emel', gender: 'Female' },
  { id: 'sv-SE-MattiasNeural', lang: 'sv-SE', label: 'Mattias', gender: 'Male' },
  { id: 'sv-SE-SofieNeural', lang: 'sv-SE', label: 'Sofie', gender: 'Female' },
]

export const RATES: readonly { value: string; label: string }[] = [
  { value: '-25%', label: '0.75x' },
  { value: '-15%', label: '0.85x' },
  { value: '-5%', label: '0.95x' },
  { value: '+0%', label: '1x' },
  { value: '+5%', label: '1.05x' },
  { value: '+15%', label: '1.15x' },
  { value: '+25%', label: '1.25x' },
  { value: '+32%', label: '1.32x' },
  { value: '+50%', label: '1.5x' },
  { value: '+64%', label: '1.64x' },
  { value: '+75%', label: '1.75x' },
  { value: '+100%', label: '2x' },
  { value: '+153%', label: '2.53x' },
]

export const RATE_VALUES = RATES.map((r) => r.value)

export function languageLabel(code: string): string {
  return LANGUAGES.find((l) => l.code === code)?.label ?? code
}

/** Language of each Kokoro voice prefix (voice/local_voices.py KOKORO_LANGUAGES). */
const KOKORO_LANGUAGES: Record<string, string> = {
  af: 'en-US', am: 'en-US', bf: 'en-GB', bm: 'en-GB', zf: 'zh-CN', zm: 'zh-CN', ef: 'es-ES', em: 'es-ES',
  ff: 'fr-FR', hf: 'hi-IN', hm: 'hi-IN', if: 'it-IT', im: 'it-IT', pf: 'pt-BR', pm: 'pt-BR'
}

/** Language and gender of each NeuTTS Mini 1 speaker (voice/local_voices.py NEUTTS_VOICES). */
const NEUTTS_VOICES_META: Record<string, { lang: string; gender: VoiceGender }> = {
  amelia: { lang: 'en-US', gender: 'Female' },
  oscar: { lang: 'en-US', gender: 'Male' },
  sylvia: { lang: 'en-US', gender: 'Female' },
  celine: { lang: 'en-US', gender: 'Female' },
  maria: { lang: 'en-US', gender: 'Female' },
  john: { lang: 'en-US', gender: 'Male' },
  phil: { lang: 'en-US', gender: 'Male' },
  mike: { lang: 'en-US', gender: 'Male' },
  cori: { lang: 'en-GB', gender: 'Female' },
  helen: { lang: 'en-GB', gender: 'Female' },
  oliver: { lang: 'en-GB', gender: 'Male' },
  george: { lang: 'en-GB', gender: 'Male' },
  arthur: { lang: 'en-GB', gender: 'Male' },
  camille: { lang: 'fr-FR', gender: 'Female' },
  chloe: { lang: 'fr-FR', gender: 'Female' },
  louis: { lang: 'fr-FR', gender: 'Male' },
  lena: { lang: 'de-DE', gender: 'Female' },
  jonas: { lang: 'de-DE', gender: 'Male' },
  felix: { lang: 'de-DE', gender: 'Male' },
  lucia: { lang: 'es-ES', gender: 'Female' },
  carmen: { lang: 'es-ES', gender: 'Female' },
  diego: { lang: 'es-ES', gender: 'Male' },
  giulia: { lang: 'it-IT', gender: 'Female' },
  marco: { lang: 'it-IT', gender: 'Male' },
  beatriz: { lang: 'pt-BR', gender: 'Female' },
  rafael: { lang: 'pt-BR', gender: 'Male' },
  haruka: { lang: 'ja-JP', gender: 'Female' },
  kenji: { lang: 'ja-JP', gender: 'Male' },
  minji: { lang: 'ko-KR', gender: 'Female' },
  junho: { lang: 'ko-KR', gender: 'Male' },
  mei: { lang: 'zh-CN', gender: 'Female' },
  wei: { lang: 'zh-CN', gender: 'Male' },
  hao: { lang: 'zh-CN', gender: 'Male' }
}

export function voiceLang(voiceId: string): string {
  const found = VOICES.find((v) => v.id === voiceId)
  if (found) return found.lang
  if (voiceId.startsWith('kokoro:')) return KOKORO_LANGUAGES[voiceId.slice(7, 9)] ?? 'en-US'
  if (voiceId.startsWith('neutts:')) return NEUTTS_VOICES_META[voiceId.slice(7)]?.lang ?? 'en-US'
  const parts = (isLocal(voiceId) ? voiceId.slice(PIPER_PREFIX.length).replace('_', '-') : voiceId).split('-')
  return parts.length >= 2 ? `${parts[0]}-${parts[1]}` : 'en-US'
}

const SYSTEM_MALE = new Set(['Aaron', 'Daniel', 'Eddy', 'Grandpa', 'Reed', 'Rishi', 'Rocko', 'Thomas'])
const SYSTEM_FEMALE = new Set(['Flo', 'Grandma', 'Karen', 'Moira', 'Samantha', 'Sandy', 'Shelley', 'Tessa', 'Victoria'])

export function voiceGender(voiceId: string): VoiceGender | null {
  const known = VOICES.find((voice) => voice.id === voiceId)
  if (known) return known.gender
  if (voiceId.startsWith('kokoro:')) {
    const gender = /^kokoro:[a-z]([fm])_/.exec(voiceId)?.[1]
    return gender === 'f' ? 'Female' : gender === 'm' ? 'Male' : null
  }
  if (voiceId.startsWith('neutts:')) return NEUTTS_VOICES_META[voiceId.slice(7)]?.gender ?? null
  if (voiceId.startsWith(PIPER_PREFIX)) {
    const name = voiceId.slice(PIPER_PREFIX.length)
    if (/(?:^|[_-])female(?:[_-]|$)/i.test(name)) return 'Female'
    if (/(?:^|[_-])male(?:[_-]|$)/i.test(name)) return 'Male'
  }
  const systemName = voiceId.replace(/^system:/, '').replace(/\s*\(.*$/, '')
  return SYSTEM_MALE.has(systemName) ? 'Male' : SYSTEM_FEMALE.has(systemName) ? 'Female' : null
}

export function isMultilingual(voiceId: string): boolean {
  return voiceId.includes('MultilingualNeural')
}

/** Lists that show male voices before female ones (the user's ranking). */
const MALE_FIRST = new Set(['en-US'])

/** Voices of a language; without `edge`, only local Piper voices. */
export function voicesForLanguage(code: string, edge = true, disabled: readonly string[] = []): readonly VoiceInfo[] {
  const all = code === MULTILINGUAL ? VOICES.filter((v) => isMultilingual(v.id)) : VOICES.filter((v) => v.lang === code)
  const list = (edge ? all : all.filter((v) => isLocal(v.id))).filter((v) => !disabled.includes(v.id))
  // Featured voices first, then one gender, then the other, keeping the curated order within each.
  const rest = list.filter((v) => !v.featured)
  const order: readonly VoiceInfo['gender'][] = MALE_FIRST.has(code) ? ['Male', 'Female'] : ['Female', 'Male']
  return [...list.filter((v) => v.featured), ...order.flatMap((g) => rest.filter((v) => v.gender === g))]
}

/** Value prefix of the divider rows in the voice picker; they cannot be picked. */
export const DIVIDER = '__divider__'

const GROUP_HEADERS = { featured: '── Top picks ──', Female: '── Female ──', Male: '── Male ──' } as const

/** Options for the voice picker: top picks, female voices, male voices, each under a header. */
export function voiceOptions(code: string, edge = true, edgeOnly = false, disabled: readonly string[] = []): { value: string; label: string; disabled?: boolean }[] {
  const list = voicesForLanguage(code, edge, disabled).filter(v => !edgeOnly || !isLocal(v.id))
  const options: { value: string; label: string; disabled?: boolean }[] = []
  const group = (v: VoiceInfo) => (v.featured ? 'featured' : v.gender)
  list.forEach((v, i) => {
    if (i === 0 || group(list[i - 1]) !== group(v)) {
      options.push({ value: `${DIVIDER}${i}`, label: GROUP_HEADERS[group(v)], disabled: true })
    }
    options.push({ value: v.id, label: voiceOptionLabel(v, code) })
  })
  return options
}

/**
 * Language to show for `voiceId`. A multilingual voice belongs to two lists, so the list the
 * user picked from (`preferred`) wins when it holds the voice; otherwise it shows as Multilingual.
 */
export function languageForVoice(voiceId: string, preferred?: string | null): string {
  if (preferred && voicesForLanguage(preferred).some((v) => v.id === voiceId)) return preferred
  return isMultilingual(voiceId) ? MULTILINGUAL : voiceLang(voiceId)
}

/** Short language name for voice labels: "French (FR)", "English (US)". */
export function shortLanguageLabel(code: string): string {
  const name = languageLabel(code).replace(/\s*\(.*\)$/, '')
  const region = code.split('-')[1]
  return region ? `${name} (${region})` : name
}

/**
 * Voice picker label. Gender is shown by the list's section headers, and Piper (local) is the
 * norm, so only Edge voices are marked. Multilingual voices are all Edge and show their home.
 */
export function voiceOptionLabel(voice: VoiceInfo, language: string): string {
  if (language === MULTILINGUAL) return `${voice.label} · ${shortLanguageLabel(voice.lang)}`
  return isLocal(voice.id) ? voice.label : `${voice.label} • Edge`
}

/** The flag for a language: its country code in lower case, or 'globe' when it has no country. */
export function languageFlag(code: string): string {
  return /^[a-z]{2,3}-([A-Z]{2})$/.exec(code)?.[1].toLowerCase() ?? 'globe'
}

/** Languages that have at least one voice; without `edge`, only those with Piper voices. */
export function languagesWithVoices(edge: boolean, disabled: readonly string[] = []): readonly { code: string; label: string }[] {
  return LANGUAGES.filter((l) => voicesForLanguage(l.code, edge, disabled).length > 0)
}

/** First local voice of the language (they always work), else its first voice. */
export function defaultVoiceForLanguage(code: string): string {
  const list = voicesForLanguage(code)
  return (list.find((v) => isLocal(v.id)) ?? list[0] ?? VOICES[0]).id
}
