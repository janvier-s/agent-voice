import assert from 'node:assert/strict'
import test from 'node:test'
import { VERSES, spokenReference, verseSpeech } from './verses'

test('references are spoken with words', () => {
  assert.equal(spokenReference('John 3:16'), 'John three colon sixteen')
  assert.equal(spokenReference('1 John 4:19'), 'First John four colon nineteen')
  assert.equal(spokenReference('Psalm 34:8'), 'Psalm thirty four colon eight')
  assert.equal(spokenReference('Ezekiel 33:11'), 'Ezekiel thirty three colon eleven')
  assert.ok(verseSpeech(VERSES[0]).startsWith('John three colon sixteen. For God'))
  for (const v of VERSES) assert.equal(/\d/.test(spokenReference(v.ref)), false, v.ref)
})
