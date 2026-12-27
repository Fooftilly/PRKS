// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { closeTopLayer, topLayer } from './top-layer'

const small = (value: boolean) => { window.prksIsSmallScreen = () => value }

afterEach(() => {
  document.body.innerHTML = ''
  document.body.className = ''
  delete window.prksIsSmallScreen
})

describe('the topmost layer of the page', () => {
  it('is nothing on a page alone, and never a hidden dialog or the sign-in', () => {
    small(true)
    document.body.innerHTML = `<aside id="right-panel"></aside>
      <div class="modal hidden" aria-modal="true"></div><div aria-modal="true" hidden></div>
      <div id="prks-sign-in" aria-modal="true"></div>`
    expect(topLayer()).toBeNull()
  })

  it('is the question above a dialog, then the dialog, then the panel under it', () => {
    small(true)
    document.body.className = 'prks-overlay-open prks-right-panel-open'
    document.body.innerHTML = `<aside id="right-panel"></aside><div id="form" class="modal" aria-modal="true"></div>
      <div id="prks-modal-unsaved-confirm" aria-modal="true"></div>`
    expect(topLayer()?.id).toBe('prks-modal-unsaved-confirm')
    document.getElementById('prks-modal-unsaved-confirm')!.classList.add('hidden')
    expect(topLayer()?.id).toBe('form')
    document.getElementById('form')!.classList.add('hidden')
    expect(topLayer()?.id).toBe('right-panel')
  })

  it('has panels only where they cover the page', () => {
    document.body.innerHTML = `<aside id="right-panel"></aside><aside class="pdf-annotation-drawer" role="dialog"></aside>`
    small(false)
    expect(topLayer()).toBeNull()
    small(true)
    expect(topLayer()?.className).toBe('pdf-annotation-drawer')
  })

  it('closes as Escape does, from an open list inside it when that has the focus', () => {
    document.body.innerHTML = '<div aria-modal="true"><input aria-expanded="true"></div>'
    const from: string[] = []
    document.addEventListener('keydown', (event) => { from.push(event.key + ' ' + (event.target as Element).tagName) })
    closeTopLayer()
    document.querySelector('input')!.focus()
    closeTopLayer()
    expect(from).toEqual(['Escape DIV', 'Escape INPUT'])
  })

  it('collapses the notes that cover a PDF', () => {
    small(true)
    document.body.innerHTML = `<div class="prks-tile--main"><div class="work-workspace work-workspace--notes-drawer">
      <button data-prks-role="work-notes-collapse-btn"></button></div></div>`
    let clicks = 0
    document.querySelector('button')!.addEventListener('click', () => { clicks += 1 })
    closeTopLayer()
    expect(clicks).toBe(1)
    document.querySelector('.work-workspace')!.classList.add('work-workspace--notes-collapsed')
    expect(topLayer()).toBeNull()
  })
})
