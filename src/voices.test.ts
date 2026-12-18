import { assert, test } from 'orca/testing'
import { RATES } from './voices'

test('keeps only the curated speed choices', () => {
  const expected = new Map([
    ['0.6x', '-40%'],
    ['0.7x', '-30%'],
    ['0.8x', '-20%'],
    ['0.86x', '-14%'],
    ['0.9x (Default)', '-10%'],
    ['0.95x', '-5%'],
    ['1.0x (Normal)', '+0%'],
    ['1.06x', '+6%'],
    ['1.1x', '+10%'],
    ['1.35x', '+35%'],
    ['2.04x', '+104%']
  ])
  assert.equal(RATES.length, expected.size)
  for (const [label, value] of expected) {
    assert.ok(RATES.some((rate) => rate.value === value && rate.label === label), `${value} ${label}`)
  }
  for (const removed of ['0.75x', '0.85x', '1.15x', '1.25x', '1.32x', '1.5x', '1.64x', '1.75x', '2.0x', '2.53x']) {
    assert.ok(!RATES.some((rate) => rate.label === removed), `${removed} should be removed`)
  }
})
