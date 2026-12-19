/**
 * The language choice: a select-only combobox (a button that opens a listbox), because native
 * select options cannot hold images. Focus stays on the button; the highlighted option is named
 * by aria-activedescendant. The list is in the top layer, so cards and popups never clip it.
 */
import { typeAhead, type LanguageOption } from '../src/panel-model.ts'
import { flagSvg } from './flags.ts'
import { iconSvg } from './icons.ts'

export type LanguageList = {
  field: HTMLElement
  /** Draws the options and the chosen one; cheap to call with nothing new. */
  update(options: readonly LanguageOption[], value: string): void
}

const GAP = 4
const EDGE = 8
const MAX_HEIGHT = 320
const PAGE = 8

function flag(code: string): HTMLElement {
  const span = document.createElement('span')
  const svg = flagSvg(code)
  span.className = svg ? 'flag' : 'flag globe'
  span.setAttribute('aria-hidden', 'true')
  span.append(svg ?? iconSvg('globe'))
  return span
}

function text(label: string): HTMLElement {
  const span = document.createElement('span')
  span.className = 'lang-text'
  span.textContent = label
  return span
}

export function createLanguageList(id: string, label: string, onPick: (value: string) => void): LanguageList {
  const field = document.createElement('div')
  field.className = 'field'
  const name = document.createElement('label')
  name.id = `${id}-label`
  name.textContent = label
  const wrap = document.createElement('span')
  wrap.className = 'select'
  const button = document.createElement('button')
  button.id = id
  button.type = 'button'
  button.className = 'lang-button'
  button.setAttribute('role', 'combobox')
  button.setAttribute('aria-labelledby', name.id)
  button.setAttribute('aria-haspopup', 'listbox')
  button.setAttribute('aria-expanded', 'false')
  button.setAttribute('aria-controls', `${id}-list`)
  const chevron = document.createElement('span')
  chevron.dataset.icon = 'chevron-down'
  chevron.append(iconSvg('chevron-down'))
  const list = document.createElement('ul')
  list.id = `${id}-list`
  list.className = 'lang-list'
  list.popover = 'manual'
  list.setAttribute('role', 'listbox')
  list.setAttribute('aria-labelledby', name.id)
  wrap.append(button, chevron, list)
  field.append(name, wrap)

  let options: readonly LanguageOption[] = []
  let value = ''
  let drawn = ''
  let open = false
  let active = -1
  let query = ''
  let queryAt = 0

  const items = () => list.children as HTMLCollectionOf<HTMLElement>

  function setActive(index: number, scroll = true): void {
    items()[active]?.classList.remove('active')
    active = index
    const item = items()[index]
    if (!item) {
      button.removeAttribute('aria-activedescendant')
      return
    }
    item.classList.add('active')
    button.setAttribute('aria-activedescendant', item.id)
    if (scroll) item.scrollIntoView({ block: 'nearest' })
  }

  /** Below the button when it fits there, else on the side with more room. */
  function place(): void {
    const at = button.getBoundingClientRect()
    const below = innerHeight - at.bottom - GAP - EDGE
    const above = at.top - GAP - EDGE
    const wanted = Math.min(MAX_HEIGHT, list.scrollHeight + 2)
    const down = below >= wanted || below >= above
    const width = Math.min(at.width, innerWidth - 2 * EDGE)
    list.style.width = `${width}px`
    list.style.left = `${Math.max(EDGE, Math.min(at.left, innerWidth - EDGE - width))}px`
    list.style.maxHeight = `${Math.max(0, Math.min(MAX_HEIGHT, down ? below : above))}px`
    list.style.top = down ? `${at.bottom + GAP}px` : 'auto'
    list.style.bottom = down ? 'auto' : `${innerHeight - at.top + GAP}px`
  }

  const onOutside = (e: Event) => {
    if (!wrap.contains(e.target as Node)) hide()
  }
  const onScroll = (e: Event) => {
    if (e.target !== list) hide()
  }

  function show(): void {
    if (open || !options.length) return
    open = true
    button.focus()
    query = ''
    list.showPopover()
    place()
    button.setAttribute('aria-expanded', 'true')
    setActive(Math.max(0, options.findIndex((o) => o.value === value)))
    document.addEventListener('pointerdown', onOutside, true)
    document.addEventListener('scroll', onScroll, true)
    addEventListener('resize', hide)
  }

  function hide(): void {
    if (!open) return
    open = false
    if (list.matches(':popover-open')) list.hidePopover()
    button.setAttribute('aria-expanded', 'false')
    setActive(-1)
    document.removeEventListener('pointerdown', onOutside, true)
    document.removeEventListener('scroll', onScroll, true)
    removeEventListener('resize', hide)
  }

  function pick(index: number): void {
    const option = options[index]
    hide()
    if (option && option.value !== value) onPick(option.value)
  }

  function search(key: string): void {
    const now = Date.now()
    query = now - queryAt > 700 ? key : query + key
    queryAt = now
    const found = typeAhead(options.map((o) => o.label), query, active)
    if (found >= 0) setActive(found)
  }

  name.addEventListener('click', () => button.focus())
  button.addEventListener('click', () => (open ? hide() : show()))
  button.addEventListener('blur', hide)
  button.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.isComposing) return
    const last = options.length - 1
    const searching = open && query !== '' && Date.now() - queryAt <= 700
    if (e.altKey) {
      if (e.key === 'ArrowDown') show()
      else if (e.key === 'ArrowUp') hide()
      else return
    } else if (e.key.length === 1 && (e.key !== ' ' || searching)) {
      show()
      search(e.key)
    } else if (!open) {
      if (!['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) return
      show()
    } else {
      switch (e.key) {
        case 'ArrowDown': setActive(Math.min(last, active + 1)); break
        case 'ArrowUp': setActive(Math.max(0, active - 1)); break
        case 'PageDown': setActive(Math.min(last, active + PAGE)); break
        case 'PageUp': setActive(Math.max(0, active - PAGE)); break
        case 'Home': setActive(0); break
        case 'End': setActive(last); break
        case 'Enter':
        case ' ': pick(active); break
        case 'Escape': hide(); break
        default: return
      }
    }
    // Also tells the panel's own keys (Escape closes the voice popup) that this one is taken.
    e.preventDefault()
  })
  // Keep focus on the button while the list is clicked or scrolled.
  list.addEventListener('pointerdown', (e) => e.preventDefault())
  list.addEventListener('mousedown', (e) => e.preventDefault())
  const indexOf = (e: Event) => [...items()].indexOf((e.target as HTMLElement).closest<HTMLElement>('.lang-option')!)
  list.addEventListener('pointermove', (e) => {
    const index = indexOf(e)
    if (index >= 0 && index !== active) setActive(index, false)
  })
  list.addEventListener('click', (e) => {
    const index = indexOf(e)
    if (index >= 0) pick(index)
  })

  return {
    field,
    update(next, chosen) {
      const sig = JSON.stringify([next, chosen])
      if (sig === drawn) return
      drawn = sig
      hide()
      options = next
      value = chosen
      const current = next.find((o) => o.value === chosen)
      button.replaceChildren(...(current ? [flag(current.flag)] : []), text(current?.label ?? chosen))
      list.replaceChildren(...next.map((o, i) => {
        const item = document.createElement('li')
        item.id = `${id}-option-${i}`
        item.className = 'lang-option'
        item.setAttribute('role', 'option')
        item.setAttribute('aria-selected', String(o.value === chosen))
        const tick = document.createElement('span')
        tick.className = 'tick'
        tick.append(iconSvg('check'))
        item.append(flag(o.flag), text(o.label), tick)
        return item
      }))
    }
  }
}
