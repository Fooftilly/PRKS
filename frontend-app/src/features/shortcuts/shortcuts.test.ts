import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { onShortcutKey, setSingleKeyShortcuts } from './shortcuts'

const page = window as unknown as Record<string, unknown>
const opened = vi.fn()

function press(key: string, target: Element = document.body, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(event)
  return event
}

function byId(id: string): HTMLElement {
  const el = document.getElementById(id)
  if (!el) throw new Error(id)
  return el
}

beforeEach(() => {
  document.body.innerHTML = `
    <div id="other"><input type="search" id="other-filter"></div>
    <div id="pane">
      <input type="search" id="hidden-filter" data-invisible>
      <input type="search" id="off-filter" disabled>
      <input type="text" id="filter" data-prks-page-filter value="old">
      <textarea id="text"></textarea>
      <div class="CodeMirror"><span id="notes"></span></div>
      <div data-prks-role="pdf-viewer"><div id="pdf"></div></div>
      <button id="button"></button>
    </div>`
  Element.prototype.checkVisibility = function () { return !this.hasAttribute('data-invisible') }
  page.prksGetFocusedTabContext = () => ({ root: byId('pane') })
  page.prksAnyModalOpen = () => false
  page.openModal = opened
  document.addEventListener('keydown', onShortcutKey)
})

afterEach(() => {
  document.removeEventListener('keydown', onShortcutKey)
  setSingleKeyShortcuts(true)
  localStorage.clear()
  opened.mockClear()
  Reflect.deleteProperty(Element.prototype, 'checkVisibility')
  for (const name of ['prksGetFocusedTabContext', 'prksAnyModalOpen', 'openModal']) Reflect.deleteProperty(page, name)
  document.body.innerHTML = ''
})

describe('single-key shortcuts', () => {
  it('"/" selects the first filter in use on the focused pane', () => {
    expect(press('/', byId('button')).defaultPrevented).toBe(true)
    expect(document.activeElement?.id).toBe('filter')
    expect((byId('filter') as HTMLInputElement).selectionEnd).toBe(3)
  })

  it('"/" keeps its default on a page without a filter', () => {
    byId('filter').remove()
    expect(press('/').defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(document.body)
  })

  it('"?" opens the list, also typed with Shift', () => {
    press('?', document.body, { shiftKey: true })
    expect(opened).toHaveBeenCalledExactlyOnceWith('shortcuts-modal')
  })

  it.each(['filter', 'text', 'notes', 'pdf'])('leaves a key typed in %s alone', id => {
    expect(press('?', byId(id)).defaultPrevented).toBe(false)
    expect(press('/', byId(id)).defaultPrevented).toBe(false)
    expect(opened).not.toHaveBeenCalled()
  })

  it.each([{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { repeat: true }, { isComposing: true }])(
    'ignores the key with %o', init => {
      press('?', document.body, init)
      expect(opened).not.toHaveBeenCalled()
    })

  it('waits for an open dialog', () => {
    page.prksAnyModalOpen = () => true
    press('?')
    page.prksAnyModalOpen = () => false
    byId('other').setAttribute('aria-modal', 'true')
    press('?')
    expect(opened).not.toHaveBeenCalled()
    byId('other').hidden = true
    press('?')
    expect(opened).toHaveBeenCalledTimes(1)
  })

  it('does nothing once turned off, and the browser remembers it', async () => {
    setSingleKeyShortcuts(false)
    press('?')
    press('/')
    expect(opened).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(document.body)
    vi.resetModules()
    expect((await import('./shortcuts')).singleKeyShortcuts.value).toBe(false)
  })
})
