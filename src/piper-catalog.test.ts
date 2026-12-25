import { assert, test } from 'orca/testing'
import { PIPER_VOICES_REVISION, isPiperCatalogVoice, parsePiperCatalog, searchPiperCatalog } from './piper-catalog.ts'

const catalog = {
  'en_US-amy-medium': {
    key: 'en_US-amy-medium',
    name: 'amy',
    language: { code: 'en_US', family: 'en', name_english: 'English', country_english: 'United States' },
    quality: 'medium',
    files: {
      'en/en_US/amy/medium/en_US-amy-medium.onnx': { size_bytes: 68_000_000 },
      'en/en_US/amy/medium/en_US-amy-medium.onnx.json': { size_bytes: 4000 },
      'en/en_US/amy/medium/MODEL_CARD': { size_bytes: 300 }
    }
  },
  'fr_FR-siwis-medium': {
    key: 'fr_FR-siwis-medium',
    name: 'siwis',
    language: { code: 'fr_FR', family: 'fr', name_english: 'French', country_english: 'France' },
    quality: 'medium',
    files: {
      'fr/fr_FR/siwis/medium/fr_FR-siwis-medium.onnx': { size_bytes: 68_000_000 },
      'fr/fr_FR/siwis/medium/fr_FR-siwis-medium.onnx.json': { size_bytes: 4000 },
      'fr/fr_FR/siwis/medium/MODEL_CARD': { size_bytes: 300 }
    }
  },
  'en_US-invalid-medium': {
    key: 'en_US-invalid-medium',
    name: 'invalid',
    language: { code: 'en_US', family: 'en', name_english: 'English', country_english: 'United States' },
    quality: 'medium',
    files: { '../outside/en_US-invalid-medium.onnx': { size_bytes: 10 } }
  }
}

test('parses complete official Piper entries and excludes unsafe or incomplete paths', () => {
  const voices = parsePiperCatalog(catalog)
  assert.equal(voices.length, 2)
  assert.deepEqual(voices[0], {
    id: 'en_US-amy-medium',
    label: 'Amy · medium',
    lang: 'en-US',
    languageLabel: 'English (United States)',
    quality: 'medium',
    sizeBytes: 68_000_000,
    modelCardUrl: `https://huggingface.co/rhasspy/piper-voices/blob/${PIPER_VOICES_REVISION}/en/en_US/amy/medium/MODEL_CARD`
  })
  assert.ok(isPiperCatalogVoice(voices[0]))
  assert.ok(!isPiperCatalogVoice({ ...voices[0], modelCardUrl: 'https://example.com/model' }))
})

test('searches by speaker, model ID, language and country', () => {
  const voices = parsePiperCatalog(catalog)
  assert.deepEqual(searchPiperCatalog(voices, 'amy').map((voice) => voice.id), ['en_US-amy-medium'])
  assert.deepEqual(searchPiperCatalog(voices, 'France').map((voice) => voice.id), ['fr_FR-siwis-medium'])
  assert.equal(searchPiperCatalog(voices, 'no match').length, 0)
})
