// Curated Microsoft Edge neural voices and playback options.
export type VoiceInfo = { id: string; lang: string; label: string; gender: 'Male' | 'Female' }

export const LANGUAGES: readonly { code: string; label: string }[] = [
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
  { id: 'en-US-AndrewMultilingualNeural', lang: 'en-US', label: 'Andrew', gender: 'Male' },
  { id: 'en-US-AriaNeural', lang: 'en-US', label: 'Aria', gender: 'Female' },
  { id: 'en-US-AvaMultilingualNeural', lang: 'en-US', label: 'Ava', gender: 'Female' },
  { id: 'en-US-BrianMultilingualNeural', lang: 'en-US', label: 'Brian', gender: 'Male' },
  { id: 'en-US-ChristopherNeural', lang: 'en-US', label: 'Christopher', gender: 'Male' },
  { id: 'en-US-EmmaMultilingualNeural', lang: 'en-US', label: 'Emma', gender: 'Female' },
  { id: 'en-US-GuyNeural', lang: 'en-US', label: 'Guy', gender: 'Male' },
  { id: 'en-US-JennyNeural', lang: 'en-US', label: 'Jenny', gender: 'Female' },
  { id: 'en-GB-LibbyNeural', lang: 'en-GB', label: 'Libby', gender: 'Female' },
  { id: 'en-GB-MaisieNeural', lang: 'en-GB', label: 'Maisie', gender: 'Female' },
  { id: 'en-GB-RyanNeural', lang: 'en-GB', label: 'Ryan', gender: 'Male' },
  { id: 'en-GB-SoniaNeural', lang: 'en-GB', label: 'Sonia', gender: 'Female' },
  { id: 'en-GB-ThomasNeural', lang: 'en-GB', label: 'Thomas', gender: 'Male' },
  { id: 'en-AU-NatashaNeural', lang: 'en-AU', label: 'Natasha', gender: 'Female' },
  { id: 'en-AU-WilliamNeural', lang: 'en-AU', label: 'William', gender: 'Male' },
  { id: 'fr-FR-DeniseNeural', lang: 'fr-FR', label: 'Denise', gender: 'Female' },
  { id: 'fr-FR-EloiseNeural', lang: 'fr-FR', label: 'Eloise', gender: 'Female' },
  { id: 'fr-FR-HenriNeural', lang: 'fr-FR', label: 'Henri', gender: 'Male' },
  { id: 'fr-FR-RemyMultilingualNeural', lang: 'fr-FR', label: 'Remy', gender: 'Male' },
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
  { value: '-40%', label: '0.6x' },
  { value: '-30%', label: '0.7x' },
  { value: '-25%', label: '0.75x' },
  { value: '-20%', label: '0.8x' },
  { value: '-15%', label: '0.85x' },
  { value: '-14%', label: '0.86x' },
  { value: '-10%', label: '0.9x (Default)' },
  { value: '-5%', label: '0.95x' },
  { value: '+0%', label: '1.0x (Normal)' },
  { value: '+6%', label: '1.06x' },
  { value: '+10%', label: '1.1x' },
  { value: '+15%', label: '1.15x' },
  { value: '+25%', label: '1.25x' },
  { value: '+32%', label: '1.32x' },
  { value: '+35%', label: '1.35x' },
  { value: '+50%', label: '1.5x' },
  { value: '+64%', label: '1.64x' },
  { value: '+75%', label: '1.75x' },
  { value: '+100%', label: '2.0x' },
  { value: '+104%', label: '2.04x' },
  { value: '+153%', label: '2.53x' },
]

export const RATE_VALUES = RATES.map((r) => r.value)

export function languageLabel(code: string): string {
  return LANGUAGES.find((l) => l.code === code)?.label ?? code
}

export function voiceLang(voiceId: string): string {
  const found = VOICES.find((v) => v.id === voiceId)
  if (found) return found.lang
  const parts = voiceId.split('-')
  return parts.length >= 2 ? `${parts[0]}-${parts[1]}` : 'en-US'
}

export function voicesForLanguage(code: string): readonly VoiceInfo[] {
  return VOICES.filter((v) => v.lang === code)
}

export function defaultVoiceForLanguage(code: string): string {
  return voicesForLanguage(code)[0]?.id ?? VOICES[0].id
}
