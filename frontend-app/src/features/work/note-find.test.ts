import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { noteMatches, type NoteEditor } from './note-find'
import WorkResearchNotes from './WorkResearchNotes.vue'

function note(text = 'Tide at noon, low tide at dusk.', preview = false) {
  let change: (() => void) | undefined
  const clear = vi.fn()
  const cm = {
    getValue: () => text,
    getScrollInfo: () => ({ top: 80, left: 0, clientHeight: 120 }),
    posFromIndex: (ch: number) => ({ line: 0, ch }),
    charCoords: () => ({ top: 240, bottom: 260 }),
    markText: vi.fn(() => ({ clear })),
    scrollTo: vi.fn(), scrollIntoView: vi.fn(), setCursor: vi.fn(), focus: vi.fn(), refresh: vi.fn(),
    on: (_: string, handler: () => void) => { change = handler },
    off: vi.fn(),
  }
  const editor: NoteEditor = { codemirror: cm, isPreviewActive: () => preview, togglePreview: vi.fn() }
  const pane = mount(WorkResearchNotes, {
    props: { currentEditor: () => editor, editorRegionId: 'region', initialText: text }, attachTo: document.body,
  })
  const wrap = document.createElement('div')
  wrap.className = 'CodeMirror'
  pane.get('.work-notes-editor-wrap').element.append(wrap)
  return { cm, pane, editor, clear, change: () => change?.() }
}

afterEach(() => { document.body.replaceChildren() })

describe('Find in Research Notes', () => {
  it('matches literal text at editor offsets, including Markdown, metacharacters and emoji', () => {
    expect(noteMatches('🌱 [[a.b]]\n[[A.B]] [[acb]]', '[[a.b]]')).toEqual([3, 11])
    expect(noteMatches('x\\y', '\\')).toEqual([1])
    expect(noteMatches('aaa', 'aa')).toEqual([0])
    expect(noteMatches('text', '')).toEqual([])
  })

  it('steps in both directions and restores the reading position without moving the caret', async () => {
    const { cm, pane, clear } = note()
    const trigger = pane.get('[data-notes-find-open]')
    await trigger.trigger('click')
    const field = pane.get('input')
    expect(document.activeElement).toBe(field.element)
    await field.setValue('tide')
    expect(pane.get('[data-notes-find]').text()).toContain('1 / 2')
    await field.trigger('keydown', { key: 'Enter', shiftKey: true })
    expect(cm.markText).toHaveBeenLastCalledWith({ line: 0, ch: 18 }, { line: 0, ch: 22 }, expect.anything())
    await field.trigger('keydown', { key: 'Enter' })
    expect(pane.get('[data-notes-find]').text()).toContain('1 / 2')
    await field.trigger('keydown', { key: 'Escape' })
    await nextTick()
    expect(clear).toHaveBeenCalledTimes(3)
    expect(cm.scrollTo).toHaveBeenLastCalledWith(0, 80)
    expect(cm.setCursor).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(trigger.element)
    pane.unmount()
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
    const trigger = pane.get('[data-notes-find-open]')
    await trigger.trigger('click')
    await pane.get('input').setValue('absent')
    expect(pane.get('[data-go-to-match]').attributes('disabled')).toBeDefined()
    await pane.get('input').setValue('tide')
    await pane.get('[data-next]').trigger('click')
    await pane.get('[data-go-to-match]').trigger('click')
    expect(cm.setCursor).toHaveBeenCalledWith({ line: 0, ch: 22 })
    expect(other.cm.markText).not.toHaveBeenCalled()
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
