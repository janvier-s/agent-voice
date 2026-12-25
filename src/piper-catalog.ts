export type PiperCatalogVoice = {
  id: string
  label: string
  lang: string
  languageLabel: string
  quality: 'x_low' | 'low' | 'medium' | 'high'
  sizeBytes: number
  modelCardUrl: string
}

export const PIPER_VOICES_REVISION = '6f75de497640247e030d7607ac2a5fe335b6f8e9'
export const PIPER_VOICES_INDEX_SHA256 = '6e67342ffef49ae65fcbc450c953e66cebfeb5ec056bca53fac8cb9c89eb908b'

const ID = /^[a-z]{2,3}_[A-Z]{2}-[a-zA-Z0-9_]+-(?:x_low|low|medium|high)$/
const CODE = /^[a-z]{2,3}_[A-Z]{2}$/
const QUALITIES = new Set<PiperCatalogVoice['quality']>(['x_low', 'low', 'medium', 'high'])

export function isPiperCatalogVoice(value: unknown): value is PiperCatalogVoice {
  if (!value || typeof value !== 'object') return false
  const voice = value as Partial<PiperCatalogVoice>
  return typeof voice.id === 'string' && ID.test(voice.id)
    && typeof voice.label === 'string' && !!voice.label
    && typeof voice.lang === 'string' && /^[a-z]{2,3}-[A-Z]{2}$/.test(voice.lang)
    && typeof voice.languageLabel === 'string' && !!voice.languageLabel
    && typeof voice.quality === 'string' && QUALITIES.has(voice.quality as PiperCatalogVoice['quality'])
    && typeof voice.sizeBytes === 'number' && Number.isSafeInteger(voice.sizeBytes) && voice.sizeBytes > 0
    && typeof voice.modelCardUrl === 'string'
    && (voice.modelCardUrl.startsWith(`https://huggingface.co/rhasspy/piper-voices/blob/${PIPER_VOICES_REVISION}/`)
      || voice.modelCardUrl.startsWith('https://huggingface.co/rhasspy/piper-voices/blob/main/'))
}

/** Parse only complete Piper entries whose model, matching config, and model card are present. */
export function parsePiperCatalog(value: unknown): PiperCatalogVoice[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return []
  const voices: PiperCatalogVoice[] = []
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const item = raw as Record<string, unknown>
    const language = item.language && typeof item.language === 'object' ? item.language as Record<string, unknown> : null
    const files = item.files && typeof item.files === 'object' ? item.files as Record<string, unknown> : null
    const code = language?.code
    const family = language?.family
    const name = item.name
    const quality = item.quality
    if (item.key !== id || !ID.test(id) || typeof code !== 'string' || !CODE.test(code)
      || typeof family !== 'string' || !/^[a-z]{2,3}$/.test(family)
      || typeof name !== 'string' || !/^[a-zA-Z0-9_]+$/.test(name)
      || typeof quality !== 'string' || !QUALITIES.has(quality as PiperCatalogVoice['quality'])
      || !files) continue

    const prefix = `${family}/${code}/${name}/${quality}/`
    const modelPath = `${prefix}${id}.onnx`
    const configPath = `${modelPath}.json`
    const cardPath = `${prefix}MODEL_CARD`
    const model = modelPath ? files[modelPath] as Record<string, unknown> : null
    const english = language?.name_english
    const country = language?.country_english
    if (!(modelPath in files) || !(configPath in files) || !(cardPath in files)
      || !model || typeof model.size_bytes !== 'number' || !Number.isSafeInteger(model.size_bytes) || model.size_bytes <= 0
      || typeof english !== 'string' || !english
      || typeof country !== 'string' || !country) continue

    voices.push({
      id,
      label: `${name.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase())} · ${quality.replace('_', ' ')}`,
      lang: code.replace('_', '-'),
      languageLabel: `${english} (${country})`,
      quality: quality as PiperCatalogVoice['quality'],
      sizeBytes: model.size_bytes,
      modelCardUrl: `https://huggingface.co/rhasspy/piper-voices/blob/${PIPER_VOICES_REVISION}/${cardPath}`
    })
  }
  return voices.sort((a, b) => a.lang.localeCompare(b.lang) || a.label.localeCompare(b.label))
}

export function searchPiperCatalog(voices: readonly PiperCatalogVoice[], query: string, limit = 40): PiperCatalogVoice[] {
  const needle = query.trim().toLocaleLowerCase()
  const matches = needle
    ? voices.filter((voice) => `${voice.id} ${voice.label} ${voice.lang} ${voice.languageLabel}`.toLocaleLowerCase().includes(needle))
    : voices
  return matches.slice(0, Math.max(1, Math.min(100, Math.floor(limit))))
}
