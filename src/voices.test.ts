import { assert, test } from 'orca/testing'
import {
  DEFAULT_VOICE,
  shortLanguageLabel,
  languagesWithVoices,
  languageOptionLabel,
  DIVIDER,
  voiceOptions,
  MULTILINGUAL,
  RATES,
  VOICES,
  defaultVoiceForLanguage,
  languageForVoice,
  voiceOptionLabel,
  voicesForLanguage
} from './voices'

test('keeps only the curated speed choices', () => {
  const expected = new Map([
    ['0.75x', '-25%'],
    ['0.85x', '-15%'],
    ['0.95x', '-5%'],
    ['1x', '+0%'],
    ['1.05x', '+5%'],
    ['1.15x', '+15%'],
    ['1.25x', '+25%'],
    ['1.32x', '+32%'],
    ['1.5x', '+50%'],
    ['1.64x', '+64%'],
    ['1.75x', '+75%'],
    ['2x', '+100%'],
    ['2.53x', '+153%']
  ])
  assert.equal(RATES.length, expected.size)
  for (const [label, value] of expected) {
    assert.ok(RATES.some((rate) => rate.value === value && rate.label === label), `${value} ${label}`)
  }
})

test('lists every multilingual voice under Multilingual', () => {
  const ids = voicesForLanguage(MULTILINGUAL).map((v) => v.id)
  assert.ok(ids.length > 4)
  assert.ok(ids.every((id) => id.includes('MultilingualNeural')))
  assert.ok(ids.includes('fr-FR-RemyMultilingualNeural'))
  assert.equal(defaultVoiceForLanguage(MULTILINGUAL), 'en-US-AndrewMultilingualNeural')
})

test('shows a multilingual voice in the list it was picked from', () => {
  assert.equal(languageForVoice('en-US-AndrewMultilingualNeural'), MULTILINGUAL)
  assert.equal(languageForVoice('en-US-AndrewMultilingualNeural', 'en-US'), 'en-US')
  assert.equal(languageForVoice('en-US-AndrewMultilingualNeural', 'fr-FR'), MULTILINGUAL)
  assert.equal(languageForVoice('fr-FR-DeniseNeural', MULTILINGUAL), 'fr-FR')
  const remy = VOICES.find((v) => v.id === 'fr-FR-RemyMultilingualNeural')!
  assert.equal(voiceOptionLabel(remy, MULTILINGUAL), 'Remy · French (FR)')
  assert.equal(voiceOptionLabel(remy, 'fr-FR'), 'Remy • Edge')
})

test('defaults to local Lessac in English (US), with the ranked list under group headers', () => {
  assert.equal(DEFAULT_VOICE, 'piper:en_US-hfc_male-medium')
  assert.equal(languageForVoice(DEFAULT_VOICE), 'en-US')
  assert.equal(defaultVoiceForLanguage('en-US'), DEFAULT_VOICE)
  assert.equal(defaultVoiceForLanguage(MULTILINGUAL), 'en-US-AndrewMultilingualNeural')
  assert.equal(defaultVoiceForLanguage('fr-FR'), 'piper:fr_FR-siwis-medium')
  assert.deepEqual(voiceOptions('en-US').map((o) => o.label), [
    '── Top picks ──', 'Andrew • Edge', 'Ava • Edge',
    '── Male ──', 'Brian • Edge', 'HFC', 'Christopher • Edge', 'Guy • Edge', 'Ryan', 'Joe',
    '── Female ──', 'Aria • Edge', 'Emma • Edge', 'Jenny • Edge', 'Lessac', 'Kristin', 'Amy'
  ])
  const headers = voiceOptions('en-US').filter((o) => o.value.startsWith(DIVIDER))
  assert.equal(headers.length, 3)
  assert.ok(headers.every((o) => o.disabled))
  assert.deepEqual(voiceOptions(MULTILINGUAL).slice(0, 3).map((o) => o.label), ['── Top picks ──', 'Andrew · English (US)', 'Ava · English (US)'])
  assert.equal(shortLanguageLabel('fr-CA'), 'French (CA)')
  assert.equal(languageOptionLabel(MULTILINGUAL, false), 'Multilingual • Edge')
  assert.equal(languageOptionLabel('en-US', true), '🇺🇸  English (US)')
  assert.equal(languageOptionLabel('en-US', false), 'English (US)')
  assert.ok(!voicesForLanguage(MULTILINGUAL).some((v) => v.id.startsWith('piper:')))
  // Other languages: a Female header, then a Male header.
  assert.deepEqual(voiceOptions('fr-FR').filter((o) => o.disabled).map((o) => o.label), ['── Female ──', '── Male ──'])
})

test('without Edge, lists hold only Piper voices and languages that have one', () => {
  assert.ok(voiceOptions('en-US', false).filter((o) => !o.disabled).every((o) => !o.label.includes('Edge')))
  assert.deepEqual(voiceOptions('en-US', false).filter((o) => o.disabled).map((o) => o.label), ['── Male ──', '── Female ──'])
  const codes = languagesWithVoices(false).map((l) => l.code)
  assert.ok(!codes.includes(MULTILINGUAL))
  assert.ok(!codes.includes('ja-JP'))
  assert.ok(codes.includes('en-US') && codes.includes('fr-FR'))
  assert.equal(languagesWithVoices(true).length, 22)
})
