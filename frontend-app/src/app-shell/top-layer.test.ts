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

  it('is the sign-in over a page that waits for it', () => {
    small(false)
    document.body.innerHTML = '<div id="prks-sign-in" aria-modal="true"><button id="prks-sign-in-later"></button></div>'
    expect(topLayer()?.id).toBe('prks-sign-in')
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

  it('is a menu of the PDF viewer, and its outline only where that covers the page', () => {
    small(false)
    document.body.innerHTML = `<div class="prks-pdf-toolbar__menu" role="status"></div>
      <aside class="prks-pdf-outline"></aside><div class="prks-pdf-toolbar__menu" role="menu"></div>`
    expect(topLayer()?.getAttribute('role')).toBe('menu')
    document.querySelector('[role="menu"]')!.className = 'prks-pdf-selection-popup'
    expect(topLayer()?.className).toBe('prks-pdf-selection-popup')
    topLayer()!.remove()
    expect(topLayer()).toBeNull()
    small(true)
    expect(topLayer()?.className).toBe('prks-pdf-outline')
    document.querySelector('aside')!.hidden = true
    expect(topLayer()).toBeNull()
  })

  it('is an open list of a field on the page, but not one behind a dialog', () => {
    small(true)
    document.body.className = 'prks-right-panel-open prks-overlay-open'
    document.body.innerHTML = `<aside id="right-panel"><input role="combobox" aria-expanded="true">
      <div class="combobox-results is-open"></div><div class="prks-doc-type-menu__panel"></div></aside>
      <div id="prks-hint-popover"></div><div id="form" aria-modal="true"></div>`
    const names: string[] = []
    for (let layer = topLayer(); layer; layer = topLayer()) {
      names.push(layer.id || layer.className || layer.tagName)
      layer.classList.add('hidden')
    }
    expect(names).toEqual(['form', 'INPUT', 'combobox-results is-open', 'prks-doc-type-menu__panel', 'prks-hint-popover', 'right-panel'])
  })

  it('is the highlights of a text field beside the page, but not those of a note', () => {
    document.body.innerHTML = '<aside id="right-panel"><div id="panel-highlights"><section class="highlights-panel"></section></div></aside>'
    expect(topLayer()).toBeNull()
    const list = document.querySelector('section')!
    list.classList.add('highlights-panel--field')
    expect(topLayer()).toBe(list)
    list.parentElement!.hidden = true
    expect(topLayer()).toBeNull()
  })

  it('is never a disclosure inside a closed drawer', () => {
    small(true)
    document.body.innerHTML = `<div class="app-container--tiled"><aside id="right-panel">
      <details data-prks-escape-closes open></details></aside></div>`
    expect(topLayer()).toBeNull()
    small(false)
    expect(topLayer()).toBeNull()
    document.body.className = 'prks-right-panel-open'
    expect(topLayer()?.tagName).toBe('DETAILS')
    document.body.className = ''
    document.querySelector('div')!.className = ''
    expect(topLayer()?.tagName).toBe('DETAILS')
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

  it('leaves the notes under a video to the page', () => {
    small(true)
    document.body.innerHTML = `<div class="prks-tile--main"><div class="work-workspace work-workspace--notes-drawer">
      <div class="work-video-pane"></div></div></div>`
    expect(topLayer()).toBeNull()
  })
})
