/**
 * Keyboard shortcuts: the global hotkeys (orca-plugin.json `contributes.keybindings`), the keys
 * the panel handles while it has focus, and how both are written for the person's platform.
 *
 * Orca's keybinding `when` only knows `global` and `workspace`, so a plugin cannot bind Esc only
 * while something is playing; a global Esc would take the key from terminals and editors. Esc
 * therefore pauses only inside the panel.
 */

/** Global hotkeys, the same chord on every platform (`Mod` is Cmd on macOS, Ctrl elsewhere). */
export const GLOBAL_SHORTCUTS: readonly { command: string; key: string; label: string }[] = [
  { command: 'agent-voice.play-pause', key: 'Mod+Alt+K', label: 'Play or pause' },
  { command: 'agent-voice.stop', key: 'Mod+Alt+Shift+K', label: 'Stop' },
  { command: 'agent-voice.previous', key: 'Mod+Alt+Comma', label: 'Previous sentence' },
  { command: 'agent-voice.next', key: 'Mod+Alt+Period', label: 'Next sentence' },
  { command: 'agent-voice.skip', key: 'Mod+Alt+Shift+Period', label: 'Skip to the next reply' },
  { command: 'agent-voice.read-last-reply', key: 'Mod+Alt+Shift+R', label: 'Read last reply' },
  { command: 'agent-voice.read-last-user', key: 'Mod+Alt+U', label: 'Read my last prompt' },
  { command: 'agent-voice.speak-selection', key: 'Mod+Alt+S', label: 'Read selected text' },
  { command: 'agent-voice.toggle', key: 'Mod+Alt+V', label: 'Auto-read on or off' }
]

/** Keys the panel handles while it has focus. */
export const PANEL_SHORTCUTS: readonly { keys: string[]; label: string }[] = [
  { keys: ['Space'], label: 'Play or pause' },
  { keys: ['Esc'], label: 'Pause (closes a popup first)' },
  { keys: ['Left', 'Right'], label: 'Previous or next sentence' },
  { keys: ['J', 'K'], label: 'Move to the next or previous sentence' },
  { keys: ['Up', 'Down'], label: 'Move between sentences' },
  { keys: ['Enter'], label: 'Read from the sentence in focus' }
]

const MAC_KEYS: Record<string, string> = { Mod: '\u2318', Alt: '\u2325', Shift: '\u21e7', Ctrl: '\u2303' }
const NAMED: Record<string, string> = { Comma: ',', Period: '.', Space: 'Space', Escape: 'Esc', ArrowLeft: '\u2190', ArrowRight: '\u2192', ArrowUp: '\u2191', ArrowDown: '\u2193' }

/** `Mod+Alt+Shift+K` as `⌘⌥⇧K` on macOS, `Ctrl+Alt+Shift+K` elsewhere. */
export function formatChord(chord: string, platform: string): string {
  const parts = chord.split('+')
  const key = parts.pop() ?? ''
  const name = NAMED[key] ?? key
  if (platform === 'darwin') {
    // macOS order: Control, Option, Shift, Command.
    const order = ['Ctrl', 'Alt', 'Shift', 'Mod']
    return [...parts].sort((a, b) => order.indexOf(a) - order.indexOf(b)).map((m) => MAC_KEYS[m] ?? m).join('') + name
  }
  return [...parts.map((m) => (m === 'Mod' ? 'Ctrl' : m)), name].join('+')
}

export function globalChord(command: string, platform: string): string | null {
  const found = GLOBAL_SHORTCUTS.find((s) => s.command === command)
  return found ? formatChord(found.key, platform) : null
}

/** "Stop (⌘⌥⇧K)" for a tooltip, or the bare label when there is no shortcut. */
export function withShortcut(label: string, ...keys: (string | null | undefined)[]): string {
  const shown = keys.filter((k): k is string => !!k)
  return shown.length ? `${label} (${shown.join(', ')})` : label
}

/** What the focused element is, as far as keys are concerned. */
export type Target = 'text' | 'select' | 'slider' | 'tablist' | 'radiogroup' | 'menu' | 'button' | 'line' | 'other'

export type KeyState = {
  /** A popup (speed, volume, voice) is open. */
  popover: boolean
  playing: boolean
  paused: boolean
  /** The transcript rows are the ones being read (seek is possible). */
  reading: boolean
}

export type PanelAction =
  | 'close-popover'
  | 'pause'
  | 'play-pause'
  | 'previous'
  | 'next'
  | 'focus-next'
  | 'focus-previous'
  | 'read-here'

export type KeyInput = { key: string; meta?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean }

/**
 * The panel action for a key press, or null to leave the key alone (inputs, selects, sliders,
 * tabs and radio groups keep their own keys; chords with modifiers stay global hotkeys).
 */
export function panelAction(input: KeyInput, target: Target, state: KeyState): PanelAction | null {
  if (input.meta || input.ctrl || input.alt) return null
  const key = input.key
  if (key === 'Escape') {
    if (state.popover) return 'close-popover'
    return state.playing && !state.paused ? 'pause' : null
  }
  if (input.shift) return null
  if (target === 'text' || target === 'select' || target === 'slider') return null
  const ownsArrows = target === 'tablist' || target === 'radiogroup' || target === 'menu'
  switch (key) {
    case ' ':
    case 'Spacebar':
      // A focused button, tab or radio is pressed by Space, as everywhere else.
      return target === 'line' || target === 'other' ? 'play-pause' : null
    case 'Enter':
      return target === 'line' ? 'read-here' : null
    case 'ArrowLeft':
      return !ownsArrows && state.reading ? 'previous' : null
    case 'ArrowRight':
      return !ownsArrows && state.reading ? 'next' : null
    case 'ArrowDown':
      return target === 'line' ? 'focus-next' : null
    case 'ArrowUp':
      return target === 'line' ? 'focus-previous' : null
    case 'j':
    case 'J':
      return ownsArrows ? null : 'focus-next'
    case 'k':
    case 'K':
      return ownsArrows ? null : 'focus-previous'
    default:
      return null
  }
}
