import '../../../../frontend/js/shortcut-letter.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { noteFinder, noteHeadings, noteWordCount, type NoteEditor } from './note-find'
import WorkResearchNotes from './WorkResearchNotes.vue'

function note(text = 'Tide at noon, low tide at dusk.', preview = false) {
  let change: (() => void) | undefined
  const clear = vi.fn()
  const cm = {
    getValue: () => text,
    getCursor: () => ({ line: 0, ch: 0 }),
    getTokenAt: vi.fn(() => ({ type: 'formatting header header-2' })),
    getScrollInfo: () => ({ top: 80, left: 0, clientHeight: 120 }),
    posFromIndex: (ch: number) => ({ line: 0, ch }),
    charCoords: () => ({ top: 240, bottom: 260 }),
    markText: vi.fn(() => ({ clear })),
    getSelection: () => '', getRange: () => '', replaceRange: vi.fn(),
    scrollTo: vi.fn(), scrollIntoView: vi.fn(), setCursor: vi.fn(), focus: vi.fn(), refresh: vi.fn(),
    on: (_: string, handler: () => void) => { change = handler },
    off: vi.fn(), indexFromPos: vi.fn(() => 0), addLineWidget: vi.fn(),
  }
  const editor: NoteEditor = { codemirror: cm, isPreviewActive: () => preview, togglePreview: vi.fn() }
  const pane = mount(WorkResearchNotes, {
    props: { currentEditor: () => editor, noteForDocument: () => null, editorRegionId: 'region', opening: { phase: 'ready' as const, text: '', retry: null } }, attachTo: document.body,
  })
  const wrap = document.createElement('div')
  wrap.className = 'CodeMirror'
  pane.get('.work-notes-editor-wrap').element.append(wrap)
  return { cm, pane, editor, clear, change: () => change?.() }
}

afterEach(() => { document.body.replaceChildren() })

describe('Find in Research Notes', () => {
  it('matches literal text at editor offsets, including Markdown, metacharacters and emoji', () => {
    const find = (text: string, query: string, asTyped = false) =>
      noteFinder(text)(query, asTyped).map(({ from, to }) => [from, text.slice(from, to)])
    expect(find('🌱 [[a.b]]\n[[A.B]] [[acb]]', '[[a.b]]')).toEqual([[3, '[[a.b]]'], [11, '[[A.B]]']])
    expect(find('x\\y', '\\')).toEqual([[1, '\\']])
    expect(find('aaa', 'aa')).toEqual([[0, 'aa']])
    expect(find('text', '')).toEqual([])
    expect(find('Škola, škola, skola\u030c!', 'skola')).toEqual([[0, 'Škola'], [7, 'škola'], [14, 'skola\u030c']])
    expect(find('ΛΟΓΟΣ λόγος', 'λογοσ').map(([at]) => at)).toEqual([0, 6])
    expect(find('Škola, škola, skola', 'škola', true)).toEqual([[7, 'škola']])
    expect(find('Ђорђе, Љиљана, Đorđe', 'dorde')).toEqual([[0, 'Ђорђе'], [15, 'Đorđe']])
    expect(find('Ljiljana, Љиљана', 'љиљана').map(([at]) => at)).toEqual([0, 10])
    expect(find('각 가', '가')).toEqual([[2, '가']])
    expect(find('\u09df \u09af', '\u09af')).toEqual([[2, '\u09af']])
    expect(find('\u09af\u09bc \u09af', '\u09af')).toEqual([[3, '\u09af']])
    expect(find('\u09af\u09bc \u09df', '\u09df').map(([at]) => at)).toEqual([0, 3])
    expect(find('がか', 'か')).toEqual([[1, 'か']])
  })

  it('opens with the first text of the search that the note holds', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    const { pane, cm } = note()
    await pane.get('.work-notes-pane').trigger('prks-find', { detail: ['noon tide', 'low tide', 'tide'] })
    await nextTick()
    expect(pane.get<HTMLInputElement>('[data-notes-find-query]').element.value).toBe('low tide')
    expect(cm.markText).toHaveBeenCalledWith({ line: 0, ch: 14 }, { line: 0, ch: 22 }, { className: 'notes-find-hit' })
    vi.unstubAllGlobals()
  })

  it('counts words', () => {
    expect(noteWordCount('# Two words\n\nwell-known, don’t – 1377 и још')).toBe(7)
  })

  it('navigates real headings by line and preserves duplicate titles as text', async () => {
    const { pane, cm } = note('# Banks\n## <b>Shore</b>\n```\n# Example\n```\n## <b>Shore</b> ##\n## #\n### ###')
    cm.getTokenAt.mockReturnValueOnce({ type: 'header header-1' })
      .mockReturnValueOnce({ type: 'header header-2' }).mockReturnValueOnce({ type: 'comment' })
    await pane.get('[data-notes-find-open]').trigger('click')
    const rows = pane.findAll('[data-note-outline] button')
    expect(rows).toHaveLength(3)
    expect(rows[0].attributes('aria-current')).toBe('location')
    expect(rows[2].get('span').text()).toBe('<b>Shore</b>')
    expect(rows[2].find('b').exists()).toBe(false)
    expect(rows[2].text()).toContain('Line 6')
    await pane.get('input').trigger('keydown', { key: 'ArrowDown' })
    expect(document.activeElement).toBe(rows[0].element)
    await rows[0].trigger('keydown', { key: 'ArrowUp' })
    expect(document.activeElement).toBe(pane.get('input').element)
    await rows[2].trigger('click')
    await nextTick()
    expect(cm.setCursor).toHaveBeenCalledWith({ line: 5, ch: 0 })
    expect(cm.focus).toHaveBeenCalledOnce()
    pane.unmount()
  })

  it('leaves the page link of a chapter out of the outline, but not a link that is the heading', () => {
    const { cm } = note()
    const link = '[[work:W-1#page=12|p. 1]]'
    expect(noteHeadings(`## Shore ${link}\n## ${link}`, cm).map(({ title }) => title)).toEqual(['Shore', link])
  })

  it('opens on the outline for a tap and on the search field for a mouse click on a touch laptop', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('coarse') }))
    const { pane } = note('## Shore\nLow tide')
    const trigger = pane.get('[data-notes-find-open]')
    await trigger.trigger('pointerdown', { pointerType: 'mouse' })
    await trigger.trigger('click', { detail: 1 })
    await nextTick()
    expect(document.activeElement).toBe(pane.get('input').element)
    await trigger.trigger('click', { detail: 1 })
    await trigger.trigger('pointerdown', { pointerType: 'touch' })
    await trigger.trigger('click', { detail: 1 })
    await nextTick()
    expect(document.activeElement).toBe(pane.get('[data-note-outline]').element)
    pane.unmount()
    vi.unstubAllGlobals()
  })

  it('switches between outline and search and returns focus on cancel', async () => {
    const { pane, cm, clear } = note('## Shore\nLow tide')
    const trigger = pane.get('[data-notes-find-open]')
    await trigger.trigger('click')
    const input = pane.get('input')
    const status = pane.get('[data-notes-find] [role="status"]').element
    expect(status.textContent).toBe('')
    await input.setValue('TIDE')
    expect(pane.find('[data-note-outline]').exists()).toBe(false)
    expect(pane.get('[data-notes-find] [role="status"]').element).toBe(status)
    expect(status.textContent).toBe('1 of 1')
    expect(cm.markText).toHaveBeenCalledOnce()
    await input.setValue('')
    expect(clear).toHaveBeenCalledOnce()
    const row = pane.get('[data-note-outline] button')
    ;(row.element as HTMLButtonElement).focus()
    await row.trigger('keydown', { key: 'Escape' })
    await nextTick()
    expect(document.activeElement).toBe(trigger.element)
    expect(cm.setCursor).not.toHaveBeenCalled()
    pane.unmount()
  })

  it('steps in both directions and restores the reading position without moving the caret', async () => {
    const { cm, pane, clear } = note()
    const trigger = pane.get('[data-notes-find-open]')
    await trigger.trigger('click')
    const field = pane.get('input')
    expect(document.activeElement).toBe(field.element)
    await field.setValue('tide')
    expect(pane.get('[data-notes-find]').text()).toContain('1 of 2')
    await field.trigger('keydown', { key: 'Enter', shiftKey: true })
    expect(cm.markText).toHaveBeenLastCalledWith({ line: 0, ch: 18 }, { line: 0, ch: 22 }, expect.anything())
    await field.trigger('keydown', { key: 'Enter' })
    expect(pane.get('[data-notes-find]').text()).toContain('1 of 2')
    await field.trigger('keydown', { key: 'Escape' })
    await nextTick()
    expect(clear).toHaveBeenCalledTimes(3)
    expect(cm.scrollTo).toHaveBeenLastCalledWith(0, 80)
    expect(cm.setCursor).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(trigger.element)
    pane.unmount()
  })

  it('replaces with one edit, and only what is typed exactly', async () => {
    const { pane, cm } = note('tide, Tide, tide')
    await pane.get('[data-notes-find-open]').trigger('click')
    await pane.get('input').setValue('tide')
    await pane.get('[data-replace-toggle]').trigger('click')
    await nextTick()
    expect(pane.get('[data-notes-find] [role="status"]').text()).toBe('1 of 2')
    await pane.get('[data-notes-replace]').setValue('ebb')
    await pane.get('[data-replace-all]').trigger('click')
    expect(cm.replaceRange.mock.calls).toEqual([['ebb, Tide, ebb', { line: 0, ch: 0 }, { line: 0, ch: 16 }]])
    expect(pane.get('[data-notes-find] [role="status"]').text()).toBe('2 places changed · 1 of 2')
    pane.unmount()
  })

  it('stops replacing when the role changes to Reader', async () => {
    const { pane, cm } = note('tide')
    await pane.get('[data-notes-find-open]').trigger('click')
    await pane.get('input').setValue('tide')
    await pane.get('[data-replace-toggle]').trigger('click')
    vi.stubGlobal('prksLibraryReadOnly', () => true)
    await pane.get('[data-replace-all]').trigger('click')
    expect(cm.replaceRange).not.toHaveBeenCalled()
    expect(pane.get('[data-notes-find] [role="status"]').text()).toBe('1 of 1')
    pane.unmount()
    vi.unstubAllGlobals()
  })

  it('offers no Replace to a Reader', async () => {
    vi.stubGlobal('prksLibraryReadOnly', () => true)
    const { pane } = note()
    await pane.get('.CodeMirror').trigger('keydown', { key: 'h', ctrlKey: true })
    await vi.waitFor(() => expect(pane.find('[data-notes-find-query]').exists()).toBe(true))
    expect(pane.find('[data-replace-toggle]').exists()).toBe(false)
    expect(pane.find('[data-notes-replace]').exists()).toBe(false)
    pane.unmount()
    vi.unstubAllGlobals()
  })

  it('returns to preview on cancel and keeps the editor open on jump', async () => {
    const { pane, editor, cm } = note('Tide', true)
    const trigger = pane.get('[data-notes-find-open]')
    await trigger.trigger('click')
    expect(editor.togglePreview).toHaveBeenCalledOnce()
    await trigger.trigger('click')
    await nextTick()
    expect(editor.togglePreview).toHaveBeenCalledTimes(2)
    await trigger.trigger('click')
    await pane.get('input').setValue('Tide')
    await pane.get('[data-go-to-match]').trigger('click')
    await nextTick()
    expect(editor.togglePreview).toHaveBeenCalledTimes(3)
    expect(cm.scrollIntoView).toHaveBeenCalledWith({ line: 0, ch: 4 }, 16)
    pane.unmount()
  })

  it('moves only the owning caret on request and closes when the note changes', async () => {
    const { cm, pane, change } = note()
    const other = note()
    await other.pane.get('[data-notes-find-open]').trigger('click')
    await other.pane.get('input').setValue('Tide')
    expect(other.cm.markText).toHaveBeenCalledOnce()
    const trigger = pane.get('[data-notes-find-open]')
    await trigger.trigger('click')
    await pane.get('input').setValue('absent')
    expect(pane.get('[data-go-to-match]').attributes('disabled')).toBeDefined()
    await pane.get('input').setValue('tide')
    await pane.get('[data-next]').trigger('click')
    await pane.get('[data-go-to-match]').trigger('click')
    await nextTick()
    expect(cm.setCursor).toHaveBeenCalledWith({ line: 0, ch: 22 })
    expect(other.cm.setCursor).not.toHaveBeenCalled()
    expect(other.cm.focus).not.toHaveBeenCalled()
    expect(other.clear).not.toHaveBeenCalled()
    expect(other.pane.get('input').element.value).toBe('Tide')
    await trigger.trigger('click')
    await pane.get('input').setValue('at')
    change()
    await nextTick()
    expect(pane.find('[data-notes-find]').exists()).toBe(false)
    expect(cm.off).toHaveBeenCalledTimes(2)
    pane.unmount()
    other.pane.unmount()
  })
})

describe('Find in Research Notes on a touch screen', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('fits the notes pane above the keyboard that the Find field opens', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }))
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => frames.push(run))
    const flushFrames = () => { for (const run of frames.splice(0)) run(0) }
    vi.stubGlobal('innerHeight', 800)
    const viewport = Object.assign(new EventTarget(), { height: 800, scale: 1, offsetTop: 0 })
    vi.stubGlobal('visualViewport', viewport)
    const { pane } = note('No headings here')
    await pane.get('[data-notes-find-open]').trigger('click')
    await nextTick()
    expect(document.activeElement).toBe(pane.get('[data-notes-find] input').element)
    flushFrames()
    viewport.height = 460
    viewport.dispatchEvent(new Event('resize'))
    flushFrames()
    await nextTick()
    const root = pane.get('.work-notes-pane')
    expect(root.attributes('data-notes-keyboard')).toBe('')
    expect(root.attributes('style')).toContain('--notes-height: 460px')
    pane.unmount()
  })
})
