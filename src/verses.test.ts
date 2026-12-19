import assert from 'node:assert/strict'
import test from 'node:test'
import { VERSES, spokenReference, verseSpeech } from './verses'

test('references are spoken as chapter and verse, after the verse text', () => {
  assert.equal(spokenReference('John 3:16'), 'John, chapter three, verse sixteen')
  assert.equal(spokenReference('1 John 4:19'), 'First John, chapter four, verse nineteen')
  assert.equal(spokenReference('Psalm 34:8'), 'Psalm thirty four, verse eight')
  assert.equal(spokenReference('Ezekiel 33:11'), 'Ezekiel, chapter thirty three, verse eleven')
  assert.ok(verseSpeech(VERSES[0]).startsWith('For God so loved'))
  assert.ok(verseSpeech(VERSES[0]).endsWith('John, chapter three, verse sixteen.'))
  for (const v of VERSES) assert.equal(/\d|:/.test(spokenReference(v.ref)), false, v.ref)
})
