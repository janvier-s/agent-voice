import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import * as K from './panel-keys.ts'

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const idle: K.KeyState = { popover: false, playing: false, paused: false, reading: false }
const reading: K.KeyState = { popover: false, playing: true, paused: false, reading: true }
const paused: K.KeyState = { ...reading, paused: true }

test('chords are written for the platform', () => {
  assert.equal(K.formatChord('Mod+Alt+Shift+K', 'darwin'), '\u2325\u21e7\u2318K')
  assert.equal(K.formatChord('Mod+Alt+Shift+K', 'linux'), 'Ctrl+Alt+Shift+K')
  assert.equal(K.formatChord('Mod+Alt+Comma', 'win32'), 'Ctrl+Alt+,')
  assert.equal(K.formatChord('Mod+Alt+Period', 'darwin'), '\u2325\u2318.')
  assert.equal(K.withShortcut('Stop', null, 'X'), 'Stop (X)')
  assert.equal(K.withShortcut('Stop'), 'Stop')
})

test('Esc closes a popup first, pauses only while speaking, and otherwise passes through', () => {
  assert.equal(K.panelAction({ key: 'Escape' }, 'other', { ...reading, popover: true }), 'close-popover')
  assert.equal(K.panelAction({ key: 'Escape' }, 'other', reading), 'pause')
  assert.equal(K.panelAction({ key: 'Escape' }, 'text', reading), 'pause')
  assert.equal(K.panelAction({ key: 'Escape' }, 'other', paused), null)
  assert.equal(K.panelAction({ key: 'Escape' }, 'other', idle), null)
})

test('Space plays or pauses, except on controls that Space presses', () => {
  assert.equal(K.panelAction({ key: ' ' }, 'other', idle), 'play-pause')
  assert.equal(K.panelAction({ key: ' ' }, 'line', reading), 'play-pause')
  for (const target of ['button', 'tablist', 'radiogroup', 'text', 'select', 'slider'] as const) {
    assert.equal(K.panelAction({ key: ' ' }, target, reading), null, target)
  }
})

test('Left and Right move by sentence only while reading and never inside controls that own arrows', () => {
  assert.equal(K.panelAction({ key: 'ArrowLeft' }, 'other', reading), 'previous')
  assert.equal(K.panelAction({ key: 'ArrowRight' }, 'line', reading), 'next')
  assert.equal(K.panelAction({ key: 'ArrowRight' }, 'other', idle), null)
  for (const target of ['tablist', 'radiogroup', 'menu', 'slider', 'select', 'text'] as const) {
    assert.equal(K.panelAction({ key: 'ArrowLeft' }, target, reading), null, target)
  }
})

test('J, K and Up, Down move the sentence focus; Enter reads from it', () => {
  assert.equal(K.panelAction({ key: 'j' }, 'other', idle), 'focus-next')
  assert.equal(K.panelAction({ key: 'k' }, 'line', reading), 'focus-previous')
  assert.equal(K.panelAction({ key: 'ArrowDown' }, 'line', idle), 'focus-next')
  assert.equal(K.panelAction({ key: 'ArrowUp' }, 'line', idle), 'focus-previous')
  assert.equal(K.panelAction({ key: 'ArrowDown' }, 'other', idle), null, 'Down still scrolls elsewhere')
  assert.equal(K.panelAction({ key: 'Enter' }, 'line', idle), 'read-here')
  assert.equal(K.panelAction({ key: 'Enter' }, 'button', idle), null)
  assert.equal(K.panelAction({ key: 'j' }, 'text', idle), null, 'typing is never taken')
})

test('chords with modifiers are left to the global hotkeys', () => {
  assert.equal(K.panelAction({ key: 'k', meta: true, alt: true }, 'other', reading), null)
  assert.equal(K.panelAction({ key: ' ', ctrl: true }, 'other', reading), null)
  assert.equal(K.panelAction({ key: 'J', shift: true }, 'other', reading), null)
})

test('the manifest binds every global shortcut, with no Esc and no chord Orca itself uses', () => {
  const manifest = JSON.parse(read('orca-plugin.json'))
  const bindings = manifest.contributes.keybindings as { command: string; key: string; when?: string }[]
  const commands = new Set((manifest.contributes.commands as { id: string }[]).map((c) => c.id))
  for (const s of K.GLOBAL_SHORTCUTS) {
    assert.ok(bindings.some((b) => b.command === s.command && b.key === s.key), `${s.command} ${s.key}`)
    assert.ok(commands.has(s.command), s.command)
  }
  for (const b of bindings) assert.equal(/Escape|Esc$/i.test(b.key), false, 'no global Esc')
  // Orca's own macOS defaults: Open Plugins, Rename worktree, Collapse projects, and others.
  const core = ['Mod+Alt+X', 'Mod+Alt+R', 'Mod+Alt+P', 'Mod+Alt+A', 'Mod+Alt+T', 'Mod+Alt+B', 'Mod+Alt+W', 'Mod+Alt+F', 'Mod+Alt+C', 'Mod+Alt+ArrowLeft', 'Mod+Alt+ArrowRight', 'Mod+Alt+ArrowUp', 'Mod+Alt+ArrowDown', 'Mod+Alt+BracketLeft', 'Mod+Alt+BracketRight', 'Mod+Alt+Minus', 'Mod+Alt+Equal']
  for (const b of bindings) assert.equal(core.includes(b.key), false, `${b.key} is Orca's own`)
  assert.equal(new Set(bindings.map((b) => b.key)).size, bindings.length, 'each chord once')
})

test('Settings lists the shortcuts and the README table matches', () => {
  assert.ok(read('panel/index.html').includes('id="shortcuts"'))
  const readme = read('README.md')
  for (const s of K.GLOBAL_SHORTCUTS) assert.ok(readme.includes(`\`${K.formatChord(s.key, 'linux')}\``), s.key)
})
