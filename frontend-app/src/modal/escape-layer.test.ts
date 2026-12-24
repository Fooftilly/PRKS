import { afterEach, describe, expect, it, vi } from 'vitest'
import uiSource from '../../../frontend/js/ui.js?raw'

const win = window as unknown as Window & { eval: (code: string) => void; prksDismissModalInnerEscapeLayer: () => boolean }
win.eval(uiSource)

function panel(id: string, disabled = false): { scope: HTMLElement; cancel: HTMLButtonElement } {
  const scope = document.createElement('div')
  scope.setAttribute('data-prks-escape-scope', '')
  scope.innerHTML = `<input id="${id}-field"><button type="button" data-prks-escape-cancel>Cancel</button>`
  const cancel = scope.querySelector('button')!
  cancel.disabled = disabled
  cancel.getClientRects = () => [new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList
  return { scope, cancel }
}

function modal(...scopes: HTMLElement[]): HTMLElement {
  const host = document.createElement('div')
  host.className = 'modal'
  host.append(...scopes)
  document.body.append(host)
  return host
}

describe('prksDismissModalInnerEscapeLayer', () => {
  afterEach(() => { document.body.innerHTML = '' })

  it('cancels the panel that holds focus, else the first panel that can cancel', () => {
    const busy = panel('busy', true)
    const open = panel('open')
    const other = panel('other')
    modal(busy.scope, open.scope, other.scope)
    const clicks = [busy, open, other].map(({ cancel }) => {
      const spy = vi.fn()
      cancel.addEventListener('click', spy)
      return spy
    })
    other.scope.querySelector('input')!.focus()
    expect(win.prksDismissModalInnerEscapeLayer()).toBe(true)
    expect(clicks.map(spy => spy.mock.calls.length)).toEqual([0, 0, 1])
    other.scope.querySelector('input')!.blur()
    expect(win.prksDismissModalInnerEscapeLayer()).toBe(true)
    expect(clicks.map(spy => spy.mock.calls.length)).toEqual([0, 1, 1])
  })

  it('keeps the modal open while the only open panel is saving', () => {
    const busy = panel('busy', true)
    modal(busy.scope)
    busy.scope.querySelector('input')!.focus()
    expect(win.prksDismissModalInnerEscapeLayer()).toBe(true)
  })

  it('lets Escape close the modal when no panel is open', () => {
    modal(document.createElement('div'))
    expect(win.prksDismissModalInnerEscapeLayer()).toBe(false)
  })
})
