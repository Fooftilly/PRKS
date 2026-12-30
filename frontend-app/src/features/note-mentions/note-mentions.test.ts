import '../../../../frontend/js/note-state.js'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NoteMentions } from '../../api/generated/openapi'
import { prksQueryClient } from '../../query/client'
import type { NoteEditor } from '../work/note-find'
import { placeOf } from './jump'
import NoteMentionsSection from './NoteMentionsSection.vue'
import { countNoteMentions, noteMentionsChanged } from './records'
import { registerNoteMentions } from './register'
import { snippetParts } from './snippet'

registerNoteMentions(window)

const occurrence = (snippet: string, marker: string, at = 0) => {
  const offset = Array.from(snippet.slice(0, snippet.indexOf(marker))).length
  return { start: at + offset, end: at + offset + Array.from(marker).length, snippet, snippet_start: offset }
}

const note = (id: string, ...occurrences: ReturnType<typeof occurrence>[]) => ({ work_id: id, title: `Note ${id}`, occurrences })

function answers(answer: NoteMentions | null, source: 'server' | 'cache' | 'unavailable' = 'server') {
  const read = vi.fn(async (..._args: unknown[]) => ({ value: answer, source }))
  window.prksOfflineReadEntity = read as unknown as typeof window.prksOfflineReadEntity
  return read
}

beforeEach(() => prksQueryClient().clear())
afterEach(() => {
  delete window.prksOfflineReadEntity
  delete window.prksSync
  document.body.replaceChildren()
})

describe('the text around a link', () => {
  it('shows each link as a reader sees it', () => {
    const marker = '[[Das Kapital|the book]]'
    expect(snippetParts(occurrence(`𝔘 [[concept:Value]] in ${marker}, see [[argument:A-1|Claim]]`, marker), 'Das Kapital'))
      .toEqual({ before: '𝔘 Value in ', link: 'the book', after: ', see Claim', marker })
    expect(snippetParts(occurrence('See [[work:W-1]].', '[[work:W-1]]'), 'Das Kapital')?.link).toBe('Das Kapital')
    expect(snippetParts(occurrence('[[concept-encoded:A%5D]] [[X]]', '[[X]]'), 'X')?.before).toBe('A] ')
  })

  it('has no half words and no half links at its ends', () => {
    const cut = (snippet: string) => {
      const parts = snippetParts(occurrence(snippet, '[[X]]'), 'X')!
      return [parts.before, parts.after]
    }
    expect(cut('…wo high waters, see [[X]] on the neap ti…')).toEqual(['… high waters, see ', ' on the neap …'])
    expect(cut('…1EEE1267|A long title]] and [[X]] as [[person:P-5E949A8…')).toEqual(['… long title and ', ' as …'])
    expect(cut('Start [[X]], as [[person:P-5|Karl Ma…')).toEqual(['Start ', ', as Karl …'])
  })

  it('is missing while the note waits for its index', () => {
    expect(snippetParts({ start: 0, end: 5, snippet: '', snippet_start: 0 }, 'X')).toBeNull()
  })
})

describe('the place of a link in a note', () => {
  it('is the link nearest to where the server saw it', () => {
    const text = '𝔘𝔘 [[A]] text [[A]]'
    expect(placeOf(text, '[[A]]', 3)).toBe(5)
    expect(placeOf(text, '[[A]]', 14)).toBe(16)
    expect(placeOf(text, '[[B]]', 3)).toBeNull()
  })

  function editor(text: string) {
    const cm = {
      getValue: () => text, posFromIndex: (offset: number) => ({ line: 0, ch: offset }), markText: vi.fn(() => ({ clear: vi.fn() })),
      setCursor: vi.fn(), charCoords: () => ({ top: 0, bottom: 0 }), getScrollInfo: () => ({ clientHeight: 0 }),
      scrollTo: vi.fn(), focus: vi.fn(), refresh: vi.fn(), on: vi.fn(), off: vi.fn(),
    }
    return { cm, editor: { codemirror: cm, isPreviewActive: () => false, togglePreview: vi.fn() } as unknown as NoteEditor }
  }

  it('is shown once, in the file that the link was opened for', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    const { cm, editor: opened } = editor('On [[A]].')
    const workspace = document.body.appendChild(document.createElement('div'))
    workspace.className = 'work-workspace--notes-collapsed'
    const expand = workspace.appendChild(document.createElement('button'))
    expand.dataset.prksRole = 'work-notes-collapse-btn'
    const clicked = vi.fn()
    expand.addEventListener('click', clicked)
    const frame = () => new Promise((done) => requestAnimationFrame(done))

    answers({ pending: false, notes: [], mentions: [note('W-2', occurrence('On [[A]].', '[[A]]'))] })
    const mentions = mount(NoteMentionsSection, { props: { type: 'work' as const, id: 'W-1', name: 'A' }, attachTo: document.body })
    await flushPromises()
    window.prksExpectPlaceOfLink!(mentions.get('a').element)
    window.prksShowExpectedNotePlace!('W-3', 'tab-1', opened, workspace)
    await frame()
    expect(cm.setCursor).not.toHaveBeenCalled()
    window.prksShowExpectedNotePlace!('W-2', 'tab-1', opened, workspace)
    window.prksShowExpectedNotePlace!('W-2', 'tab-1', opened, workspace)
    await frame()
    expect(clicked).toHaveBeenCalledOnce()
    expect(cm.setCursor).toHaveBeenCalledExactlyOnceWith({ line: 0, ch: 8 })
    vi.unstubAllGlobals()
  })
})

describe('the place of each opened note', () => {
  const frame = () => new Promise((done) => requestAnimationFrame(done))
  const preview = { codemirror: { refresh: vi.fn() }, isPreviewActive: () => true } as unknown as NoteEditor

  function opened(...hrefs: string[]) {
    const workspace = document.body.appendChild(document.createElement('div'))
    workspace.innerHTML = `<div class="editor-preview-active"><a href="${hrefs[0]}">a link of Markdown</a>`
      + `${hrefs.map((href) => `<a class="wiki-link-internal" href="${href}">x</a>`).join('')}</div>`
    const links = [...workspace.querySelectorAll('.wiki-link-internal')]
    for (const link of links) link.scrollIntoView = vi.fn()
    return { workspace, marked: () => links.map((link) => link.classList.contains('notes-find-hit')) }
  }

  it('is found in the preview of a link that has the id of a merged file', async () => {
    answers({ pending: false, notes: [], mentions: [note('W-2', occurrence('[[work:W-1|new]]', '[[work:W-1|new]]'),
      occurrence('[[work:W-0|old]]', '[[work:W-0|old]]', 50), occurrence('[[X]]', '[[X]]', 90))] })
    const wrapper = mount(NoteMentionsSection, { props: { type: 'work' as const, id: 'W-1', name: 'X' }, attachTo: document.body })
    await flushPromises()
    for (const at of [0, 1, 2]) {
      window.prksExpectPlaceOfLink!(wrapper.findAll('a')[at]!.element)
      const { workspace, marked } = opened('#/works/W-1', '#/works/W-0', '#/works/W-1')
      window.prksShowExpectedNotePlace!('W-2', 'tab-1', preview, workspace)
      await frame()
      expect(marked()).toEqual([0, 1, 2].map((place) => place === at))
    }
  })

  it('waits in every tab that was opened in the background', async () => {
    answers({ pending: false, notes: [], mentions: [note('W-2', occurrence('[[X]]', '[[X]]'), occurrence('[[X]]', '[[X]]', 50))] })
    const wrapper = mount(NoteMentionsSection, { props: { type: 'work' as const, id: 'W-1', name: 'X' }, attachTo: document.body })
    await flushPromises()
    wrapper.findAll('a').forEach((link, at) => window.prksExpectPlaceOfLink!(link.element, `tab-${at}`, true))
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_600_000)
    for (const at of [1, 0]) {
      const { workspace, marked } = opened('#/works/W-1', '#/works/W-1')
      window.prksShowExpectedNotePlace!('W-2', `tab-${at}`, preview, workspace)
      await frame()
      expect(marked()).toEqual([0, 1].map((place) => place === at))
    }
    vi.restoreAllMocks()
  })
})

describe('Mentioned in notes', () => {
  async function section() {
    const wrapper = mount(NoteMentionsSection, { props: { type: 'work' as const, id: 'W-1', name: 'Das Kapital' } })
    await flushPromises()
    return wrapper
  }

  it('lists the notes with the text around each link', async () => {
    const read = answers({ pending: false, notes: [], mentions: [note('W-2', occurrence('On [[Das Kapital]] first', '[[Das Kapital]]'),
      occurrence('and [[work:W-1|again]]', '[[work:W-1|again]]', 100))] })
    const wrapper = await section()
    expect(read.mock.calls[0]?.slice(0, 3)).toEqual(['note-mentions', 'work:W-1', '/api/works/W-1/note-mentions'])
    expect(wrapper.get('h2').text()).toBe('Mentioned in notes')
    const links = wrapper.findAll('a')
    expect(links.map((link) => link.attributes('href'))).toEqual(['#/works/W-2', '#/works/W-2'])
    expect(links.map((link) => link.text())).toEqual(['Note W-2On Das Kapital first', 'and again'])
  })

  it('lists the Notes that belong to no file beside the notes of files', async () => {
    answers({ pending: false, mentions: [note('W-2', occurrence('[[X]]', '[[X]]'))],
      notes: [{ note_id: 'N-1', title: '', excerpt: '# Tides\nSee [[X]]', occurrences: [occurrence('See [[X]]', '[[X]]')] }] })
    const links = (await section()).findAll('a')
    expect(links.map((link) => link.text()).join()).toContain('Tides')
    expect(links.map((link) => link.attributes('href')).sort()).toEqual(['#/notes/N-1', '#/works/W-2'])
  })

  it('shows five notes, then all', async () => {
    answers({ pending: false, notes: [], mentions: Array.from({ length: 12 }, (_, at) => note(`W-${at + 2}`, occurrence('[[X]]', '[[X]]'))) })
    const wrapper = mount(NoteMentionsSection, { props: { type: 'work' as const, id: 'W-1', name: 'X' }, attachTo: document.body })
    await flushPromises()
    expect(wrapper.findAll('li')).toHaveLength(5)
    expect(wrapper.get('button').text()).toBe('Show all 12')
    await wrapper.get('button').trigger('click')
    expect(wrapper.findAll('li')).toHaveLength(12)
    expect(wrapper.find('button').exists()).toBe(false)
    expect(document.activeElement?.getAttribute('href')).toBe('#/works/W-7')
  })

  it('is absent when no note links to the record, or when this device has no answer', async () => {
    answers({ pending: false, notes: [], mentions: [] })
    expect((await section()).find('section').exists()).toBe(false)
    answers(null, 'unavailable')
    prksQueryClient().clear()
    expect((await section()).find('section').exists()).toBe(false)
  })

  it('reads again while a saved note waits for its index, and after a change of links or names', async () => {
    vi.useFakeTimers()
    let heard: ((event: unknown) => void) | undefined
    window.prksSync = { subscribe: (listener) => { heard = listener; return () => undefined } }
    registerNoteMentions(window)
    const read = answers({ pending: true, notes: [], mentions: [] })
    const wrapper = mount(NoteMentionsSection, { props: { type: 'work' as const, id: 'W-1', name: 'X' } })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(read).toHaveBeenCalledTimes(2)
    answers({ pending: false, notes: [], mentions: [note('W-2', occurrence('[[X]]', '[[X]]'))] })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(wrapper.findAll('li')).toHaveLength(1)
    const later = answers({ pending: false, notes: [], mentions: [] })
    heard?.({ relayed: { acknowledged: {}, operation: 'SET_WORK_TAG' } })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(later).not.toHaveBeenCalled()
    heard?.({ relayed: { acknowledged: {}, operation: 'DELETE_WORK' } })
    await vi.advanceTimersByTimeAsync(1)
    expect(wrapper.findAll('li')).toHaveLength(0)
    answers({ pending: false, notes: [], mentions: [note('W-2', occurrence('[[X]]', '[[X]]'))] })
    window.prksNoteMentionsChanged!()
    await vi.advanceTimersByTimeAsync(1)
    expect(wrapper.findAll('li')).toHaveLength(1)
    vi.useRealTimers()
  })

  it('shows no answer from before a change when this device can read no new one', async () => {
    answers({ pending: false, notes: [], mentions: [note('W-2', occurrence('[[X]]', '[[X]]'))] })
    const wrapper = await section()
    expect(wrapper.findAll('li')).toHaveLength(1)
    answers(null, 'unavailable')
    noteMentionsChanged()
    await flushPromises()
    expect(wrapper.findAll('li')).toHaveLength(0)

    answers({ pending: false, notes: [], mentions: [note('W-2', occurrence('[[X]]', '[[X]]'))] })
    noteMentionsChanged()
    await flushPromises()
    wrapper.unmount()
    answers(null, 'unavailable')
    noteMentionsChanged()
    expect((await section()).findAll('li')).toHaveLength(0)
  })

  it('counts the notes for the question before deleting', async () => {
    answers({ pending: false, notes: [], mentions: [note('W-2', occurrence('[[X]]', '[[X]]'))] })
    expect(await countNoteMentions('person', 'P-1')).toBe(1)
    answers(null, 'unavailable')
    expect(await countNoteMentions('person', 'P-1')).toBeNull()

    vi.useFakeTimers()
    answers({ pending: true, notes: [], mentions: [] })
    const settled = countNoteMentions('person', 'P-1')
    await vi.advanceTimersByTimeAsync(600)
    answers({ pending: false, notes: [], mentions: [note('W-2', occurrence('[[X]]', '[[X]]'))] })
    await vi.advanceTimersByTimeAsync(600)
    expect(await settled).toBe(1)
    answers({ pending: true, notes: [], mentions: [note('W-2', occurrence('[[X]]', '[[X]]'))] })
    const unknown = countNoteMentions('person', 'P-1')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await unknown).toBeNull()
    vi.useRealTimers()
  })
})
