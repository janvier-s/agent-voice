import { assert, test } from 'orca/testing'
import { RATES } from './voices'

test('keeps only the curated speed choices', () => {
  const expected = new Map([
    ['0.75x', '-25%'],
    ['0.85x', '-15%'],
    ['0.95x', '-5%'],
    ['1.05x', '+5%'],
    ['1.15x', '+15%'],
    ['1.25x', '+25%'],
    ['1.32x', '+32%'],
    ['1.5x', '+50%'],
    ['1.64x', '+64%'],
    ['1.75x', '+75%'],
    ['2.0x', '+100%'],
    ['2.53x', '+153%']
  ])
  assert.equal(RATES.length, expected.size)
  for (const [label, value] of expected) {
    assert.ok(RATES.some((rate) => rate.value === value && rate.label === label), `${value} ${label}`)
  }
})
