import { assert, test } from 'orca/testing'
import { RATES } from './voices'

test('includes the custom geometric speed scale and preserves existing defaults', () => {
  const expected = new Map([
    ['-14%', '0.86x'],
    ['+6%', '1.06x'],
    ['+32%', '1.32x'],
    ['+64%', '1.64x'],
    ['+104%', '2.04x'],
    ['+153%', '2.53x']
  ])
  for (const [value, label] of expected) {
    assert.ok(RATES.some((rate) => rate.value === value && rate.label === label), `${value} ${label}`)
  }
  assert.ok(RATES.some((rate) => rate.value === '-10%' && rate.label === '0.9x (Default)'))
  assert.ok(RATES.some((rate) => rate.value === '+0%' && rate.label === '1.0x (Normal)'))
  assert.equal(RATES.length, 21)
})
