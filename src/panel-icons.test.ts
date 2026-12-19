import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (file: string) => readFileSync(new URL(`../panel/${file}`, import.meta.url), 'utf8')

test('every icon named in the panel page is in the icon table', () => {
  const icons = read('icons.ts')
  const names = [...read('index.html').matchAll(/data-icon="([^"]+)"/g)].map((m) => m[1])
  assert.ok(names.length > 10)
  const missing = names.filter((name) => !icons.includes(`\n  '${name}': '<`) && !icons.includes(`\n  ${name}: '<`))
  assert.deepEqual(missing, [])
})
