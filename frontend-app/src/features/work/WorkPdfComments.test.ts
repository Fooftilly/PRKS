import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { h, render } from 'vue'
import { readOnly } from '../library-role/role'
import { commentMargin, followCommentViewer, setWorkNotesView, workNotesView } from './comment-margin'
import WorkPdfAnnotationPopup from './WorkPdfAnnotationPopup.vue'
import WorkPdfComments from './WorkPdfComments.vue'

enableAutoUnmount(afterEach)

interface Place { annotation: object; top: number; bottom: number; end: number; right: number }

function viewer() {
  let listener: ((places: object) => void) | null = null
  return {
    onCommentPlaces: vi.fn((heard: (places: object) => void) => {
      listener = heard
      return () => { listener = null }
    }),
    selectAnnotation: vi.fn(),
    scrollBy: vi.fn(),
    writeComment: vi.fn(),
    readTextUnder: vi.fn(async (page: number, _rects: readonly number[][]) => `text of page ${page + 1}`),
    listened: () => listener !== null,
    tell: (places: Place[], selectedId = '', currentPage = 1) => listener?.({ places, selectedId, currentPage }),
  }
}

const box = { origin: { x: 1, y: 2 }, size: { width: 3, height: 4 } }
const place = (id: string, comment: string, top = 10, raw: object = {}): Place => ({
  annotation: { id, pageIndex: 0, comment, raw: { type: 9, color: '#ffcd45', segmentRects: [box], created: new Date('2026-12-26T10:00:00Z'), ...raw } },
  top, bottom: top + 10, end: top + 10, right: 50,
})

let tab = 0
let tabId: string
beforeEach(() => { tabId = `tab-${tab += 1}` })
afterEach(() => { readOnly.value = false })

const show = () => mount(WorkPdfComments, { props: { margin: commentMargin(tabId), tabId }, attachTo: document.body })
const texts = (page: ReturnType<typeof show>) => page.findAll('.work-comment__text').map((found) => found.text())

describe('comments beside the pages', () => {
  it('listens to the reader only while it is shown', async () => {
    const reader = viewer()
    followCommentViewer(tabId, reader)
    expect(reader.onCommentPlaces).not.toHaveBeenCalled()
    const page = show()
    expect(reader.listened()).toBe(true)
    page.unmount()
    expect(reader.listened()).toBe(false)
  })

  it('shows each comment with the meaning, the date and the marked text, and no highlight without a comment', async () => {
    const reader = viewer()
    followCommentViewer(tabId, reader)
    const page = show()
    reader.tell([place('a', ' My claim ', 10, { custom: { prksMeaning: 'claim' } }), place('b', '', 20), place('c', 'Drawn', 30, { type: 15 })])
    await flushPromises()
    expect(texts(page)).toEqual(['My claim', 'Drawn'])
    const [claim, drawn] = page.findAll('.work-comment')
    expect(claim!.text()).toMatch(/^Marked text: text of page 1\..*Claim.*Dec 26, 2026.*My claim$/)
    expect(drawn!.find('.work-comment__name').text()).toBe('Ink drawing')
    expect(reader.readTextUnder).toHaveBeenCalledWith(0, [[1, 2, 4, 6]])
  })

  it('moves the cards without a new list', async () => {
    const reader = viewer()
    followCommentViewer(tabId, reader)
    const page = show()
    const first = place('a', 'One')
    reader.tell([first])
    await flushPromises()
    const card = page.get('li').element as HTMLElement
    reader.tell([{ ...first, top: 77 }])
    expect(card.style.transform).toBe('translateY(49px)')
  })

  it('keeps the open comment in view while any of its text is, not only the first line', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 600))
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100)
    const reader = viewer()
    const margin = commentMargin(tabId)
    followCommentViewer(tabId, reader)
    margin.editing = 'a'
    const page = show()
    const long = { ...place('a', '', -300), end: 200 }
    reader.tell([long], 'a')
    await flushPromises()
    const card = page.get('li').element as HTMLElement
    reader.tell([long], 'a')
    expect(card.style.transform).toBe('translateY(0px)')
    reader.tell([{ ...long, top: -600, bottom: -590, end: -100 }], 'a')
    expect(card.style.transform).toBe('translateY(-600px)')
    margin.editing = ''
    vi.restoreAllMocks()
  })

  it('selects the highlight of a comment, and scrolls the pages with the wheel', async () => {
    const reader = viewer()
    followCommentViewer(tabId, reader)
    const page = show()
    reader.tell([place('a', 'One')])
    await flushPromises()
    await page.get('.work-comment').trigger('click')
    expect(reader.selectAnnotation).toHaveBeenCalledWith('a')
    reader.tell([place('a', 'One')], 'a')
    await flushPromises()
    expect(page.get('.work-comment').attributes('aria-current')).toBe('true')
    page.element.dispatchEvent(new WheelEvent('wheel', { deltaY: 30, cancelable: true }))
    expect(reader.scrollBy).toHaveBeenCalledWith(0, 30)
  })

  it('scrolls the pages once a long comment is at its end', async () => {
    const reader = viewer()
    followCommentViewer(tabId, reader)
    const page = show()
    reader.tell([place('a', 'Long')], 'a')
    await flushPromises()
    const card = page.get<HTMLElement>('.work-comment').element
    card.style.overflowY = 'auto'
    Object.defineProperties(card, { scrollHeight: { value: 500 }, clientHeight: { value: 200 } })
    const wheel = (deltaY: number) => {
      vi.mocked(reader.scrollBy).mockClear()
      card.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true }))
      return vi.mocked(reader.scrollBy).mock.calls
    }
    expect(wheel(-30)).toEqual([[0, -30]])
    expect(wheel(30)).toEqual([])
    card.scrollTop = 299.6
    expect(wheel(-30)).toEqual([])
    expect(wheel(30)).toEqual([[0, 30]])
  })

  it('follows a new reader and forgets one that is gone', async () => {
    const [old, next] = [viewer(), viewer()]
    followCommentViewer(tabId, old)
    const page = show()
    old.tell([place('a', 'Old')])
    followCommentViewer(tabId, next)
    expect(old.listened()).toBe(false)
    next.tell([place('a', 'New')])
    await flushPromises()
    expect(texts(page)).toEqual(['New'])
    followCommentViewer(tabId, null)
    await flushPromises()
    expect(texts(page)).toEqual([])
  })

  it('tells how to write one only to a person who may', async () => {
    const page = show()
    expect(page.text()).toBe('No comments on these pages. Select a highlight in the PDF to write one.')
    readOnly.value = true
    await flushPromises()
    expect(page.text()).toBe('No comments on these pages.')
  })

  it('takes the open comment box with its text, and lets it go', async () => {
    const reader = viewer()
    const margin = commentMargin(tabId)
    followCommentViewer(tabId, reader)
    const pane = document.body.appendChild(document.createElement('div'))
    render(h(WorkPdfAnnotationPopup, {
      state: { open: true, annId: 'b', epoch: 1, comment: '', meta: '', pageIndex: 0, generation: 1, deletable: true, quotable: false },
      tabId, anchor: () => null, boundary: () => pane, dock: () => margin.dock, onSave: () => {}, onClose: () => {}, onDelete: () => {},
    }), pane)
    await flushPromises()
    const text = pane.querySelector('textarea')!
    text.value = 'Half a comment'
    text.dispatchEvent(new Event('input'))
    margin.editing = 'b'
    const page = show()
    reader.tell([place('a', 'One'), place('b', '')], 'b')
    await flushPromises()
    expect(page.element.contains(text)).toBe(true)
    expect(document.activeElement).toBe(text)
    // Another comment opens: the box goes from one card to the other.
    margin.editing = 'a'
    await flushPromises()
    expect(page.element.contains(text)).toBe(true)
    page.unmount()
    await flushPromises()
    expect(pane.contains(text)).toBe(true)
    expect(text.value).toBe('Half a comment')
    render(null, pane)
    pane.remove()
    margin.editing = ''
  })

  it('remembers what the column shows on this device', () => {
    setWorkNotesView('comments')
    expect(workNotesView.value).toBe('comments')
    expect(localStorage.getItem('prks.ui.workNotesView')).toBe('comments')
    setWorkNotesView('notes')
  })
})
