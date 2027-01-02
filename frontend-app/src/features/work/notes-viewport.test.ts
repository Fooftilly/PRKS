import { createApp, nextTick } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import { keyboardFrame } from './notes-viewport'
import WorkResearchNotes from './WorkResearchNotes.vue'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('distinguishes a resized layout from browser chrome and a change of orientation', () => {
  const start = { height: 840, width: 390 }
  expect(keyboardFrame(start, { ...start, height: 760 }, null)).toBeNull()
  expect(keyboardFrame(start, { height: 390, width: 840 }, null)).toBeNull()
  expect(keyboardFrame(start, { ...start, height: 460 }, null)).toEqual({ height: 460, top: 0 })
})

it('leaves a shorter window on a mouse-first touch laptop in the normal layout', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(any-pointer: coarse)' }))
  const viewport = Object.assign(new EventTarget(), { height: 900, offsetTop: 0, scale: 1 })
  vi.stubGlobal('visualViewport', viewport)
  vi.stubGlobal('innerWidth', 1400)
  vi.stubGlobal('innerHeight', 900)
  const host = document.createElement('div')
  document.body.append(host)
  const app = createApp(WorkResearchNotes, { opening: { phase: 'ready', text: '', retry: null }, currentEditor: () => null, editorRegionId: 'notes' })
  app.mount(host)
  try {
    host.querySelector('textarea')!.focus()
    vi.stubGlobal('innerHeight', 520)
    viewport.height = 520
    viewport.dispatchEvent(new Event('resize'))
    vi.advanceTimersByTime(32)
    await nextTick()
    expect(host.querySelector('.work-notes-pane')!.hasAttribute('data-notes-keyboard')).toBe(false)
  } finally {
    app.unmount()
    host.remove()
  }
})

it('fits the focused notes to the visible area and releases the viewport on dismissal and unmount', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  const viewport = Object.assign(new EventTarget(), { height: window.innerHeight, offsetTop: 0, scale: 1 })
  vi.stubGlobal('visualViewport', viewport)
  const release = vi.spyOn(viewport, 'removeEventListener')
  const host = document.createElement('div')
  document.body.append(host)
  const app = createApp(WorkResearchNotes, { opening: { phase: 'ready', text: '', retry: null }, currentEditor: () => null, editorRegionId: 'notes' })
  app.mount(host)
  const input = host.querySelector('textarea')!
  const pane = host.querySelector('.work-notes-pane')!
  const update = async () => {
    viewport.dispatchEvent(new Event('resize'))
    vi.advanceTimersByTime(32)
    await nextTick()
  }
  try {
    input.focus()
    input.value = 'Local draft'
    viewport.height -= 320
    viewport.offsetTop = 32
    await update()
    expect(pane.hasAttribute('data-notes-keyboard')).toBe(true)
    expect(pane.getAttribute('style')).toContain('--notes-top: 32px')
    // Without Lucide the button keeps a visible name.
    expect(host.querySelector('.work-notes-dismiss .work-notes-toggle-btn__label')?.textContent).toBe('Hide keyboard')
    viewport.scale = 2
    await update()
    expect(pane.hasAttribute('data-notes-keyboard')).toBe(false)
    viewport.scale = 1
    await update()
    host.querySelector<HTMLButtonElement>('.work-notes-dismiss')!.click()
    await nextTick()
    expect(pane.hasAttribute('data-notes-keyboard')).toBe(false)
    expect(host.querySelector('textarea')).toBe(input)
    expect(input.value).toBe('Local draft')
    expect(release).toHaveBeenCalledWith('resize', expect.any(Function))
    input.focus()
    vi.stubGlobal('innerWidth', 844)
    vi.stubGlobal('innerHeight', 200)
    viewport.height = 200
    await update()
    expect(pane.hasAttribute('data-notes-keyboard')).toBe(false)
    vi.stubGlobal('innerHeight', 390)
    viewport.height = 390
    await update()
    vi.stubGlobal('innerHeight', 200)
    viewport.height = 200
    await update()
    expect(pane.hasAttribute('data-notes-keyboard')).toBe(true)
    const collapse = host.querySelector<HTMLButtonElement>('[data-prks-role="work-notes-collapse-btn"]')!
    collapse.focus()
    collapse.click()
    await nextTick()
    expect(document.activeElement).toBe(collapse)
    expect(pane.hasAttribute('data-notes-keyboard')).toBe(false)
    input.focus()
    await update()
    release.mockClear()
  } finally {
    app.unmount()
    host.remove()
  }
  expect(release).toHaveBeenCalledWith('scroll', expect.any(Function))
})
