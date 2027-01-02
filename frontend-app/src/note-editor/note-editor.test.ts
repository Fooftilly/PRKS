import { afterEach, describe, expect, it, vi } from 'vitest'
import { setHeading, toggleLines, toggleLink } from './formatting'
import { openNoteEditor } from './test-support/open-note-editor'
import type { NoteEditor, NoteEditorOptions, NoteSuggestions } from './types'

const open: NoteEditor[] = []
afterEach(() => {
  open.splice(0).forEach((editor) => editor.destroy())
  document.body.innerHTML = ''
  localStorage.clear()
})

function start(text = '', options: Partial<NoteEditorOptions> = {}): NoteEditor {
  const editor = openNoteEditor(text, {
    tools: ['bold', 'heading', 'preview', 'side-by-side', 'fullscreen', { name: 'own', icon: 'map-pin', title: 'Own tool', always: true }],
    showPreview: (preview, markdown) => { preview.textContent = `shown ${markdown}` },
    ...options,
  })
  open.push(editor)
  return editor
}

const content = () => document.querySelector<HTMLElement>('.cm-content')!
function press(key: string, held: Partial<KeyboardEventInit> & { keyCode?: number } = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...held })
  content().dispatchEvent(event)
  return event
}
const button = (name: string) => document.querySelector<HTMLButtonElement>(`.editor-toolbar .${name}`)!

describe('the text of a note', () => {
  it('comes back as it was written', () => {
    const text = '\ufeff# A\n\n\t- b  \n\u00a0c\u2028d\n\n```\n  code\n```\n\n😀 é e\u0301\n'
    expect(start(text).value()).toBe(text)
  })

  it('has one kind of line end', () => {
    const { codemirror } = start('a\r\nb\rc')
    expect(codemirror.getValue()).toBe('a\nb\nc')
    codemirror.replaceRange('x\r\ny', { line: 0, ch: 1 })
    expect(codemirror.getValue()).toBe('ax\ny\nb\nc')
  })

  it('changes places outside of it to the nearest one', () => {
    const { codemirror } = start('one\ntwo')
    codemirror.setCursor({ line: 9, ch: 9 })
    expect(codemirror.getCursor()).toEqual({ line: 1, ch: 3 })
    codemirror.setCursor({ line: 0, ch: 99 })
    expect(codemirror.getCursor()).toEqual({ line: 0, ch: 3 })
  })

  it('goes back to its field when the editor closes', () => {
    const editor = start('a')
    editor.value('b')
    open.pop()
    editor.destroy()
    expect(document.querySelector('textarea')!.value).toBe('b')
    expect(document.querySelector('.note-editor')).toBeNull()
  })
})

describe('Undo', () => {
  it('takes back an operation of several changes in one step', () => {
    const { codemirror } = start('one two')
    codemirror.operation(() => {
      codemirror.replaceRange('1', { line: 0, ch: 0 }, { line: 0, ch: 3 })
      expect(codemirror.getValue()).toBe('1 two')
      codemirror.replaceRange('2', { line: 0, ch: 2 }, { line: 0, ch: 5 })
    })
    expect(codemirror.getValue()).toBe('1 2')
    codemirror.undo()
    expect(codemirror.getValue()).toBe('one two')
    codemirror.redo()
    expect(codemirror.getValue()).toBe('1 2')
  })

  it('tells of an operation once', () => {
    const { codemirror } = start('one')
    const heard = vi.fn()
    codemirror.on('change', heard)
    codemirror.operation(() => {
      codemirror.replaceRange('a', { line: 0, ch: 0 })
      codemirror.replaceRange('b', { line: 0, ch: 0 })
    })
    expect(heard).toHaveBeenCalledTimes(1)
    codemirror.operation(() => undefined)
    expect(heard).toHaveBeenCalledTimes(1)
    codemirror.off('change', heard)
    codemirror.setValue('two')
    expect(heard).toHaveBeenCalledTimes(1)
  })

  it('keeps the words of another window and takes back the own ones', () => {
    const { codemirror } = start('first\nlast')
    codemirror.replaceRange(' own', { line: 1, ch: 4 })
    codemirror.applyForeign([{ from: 0, to: 0, text: 'theirs\n' }])
    expect(codemirror.getValue()).toBe('theirs\nfirst\nlast own')
    codemirror.undo()
    expect(codemirror.getValue()).toBe('theirs\nfirst\nlast')
  })

  it('ends where the text of another window replaced what was written here', () => {
    const { codemirror } = start('Initial notes')
    codemirror.setValue('My long text')
    codemirror.applyForeign([{ from: 0, to: 12, text: 'Theirs' }])
    codemirror.undo()
    expect(codemirror.getValue()).toBe('Theirs')
  })

  it('goes on when another window takes its own words back', () => {
    const { codemirror } = start('')
    codemirror.replaceRange('ab', { line: 0, ch: 0 })
    codemirror.applyForeign([{ from: 1, to: 1, text: 'X' }])
    codemirror.applyForeign([{ from: 1, to: 2, text: '' }])
    codemirror.undo()
    expect(codemirror.getValue()).toBe('')
  })
})

describe('marks', () => {
  it('leaves a bookmark before what is written at its place', () => {
    const { codemirror } = start('ab')
    const mark = codemirror.setBookmark({ line: 0, ch: 1 }, document.createElement('span'))
    codemirror.replaceRange('typed', { line: 0, ch: 1 })
    expect(mark.find()).toEqual({ line: 0, ch: 1 })
    codemirror.replaceRange('xx', { line: 0, ch: 0 })
    expect(mark.find()).toEqual({ line: 0, ch: 3 })
    mark.clear()
    expect(mark.find()).toBeUndefined()
  })

  it('loses all of them when another note takes the place', () => {
    const { codemirror } = start('text')
    const first = codemirror.setBookmark({ line: 0, ch: 0 }, document.createElement('b'))
    const last = codemirror.markText({ line: 0, ch: 0 }, { line: 0, ch: 2 })
    codemirror.setValue('a recovered draft')
    expect([first.find(), last.find(), document.querySelector('.cm-line b')]).toEqual([undefined, undefined, null])
  })

  it('moves marked text, and loses it with its text', () => {
    const { codemirror } = start('one two')
    const mark = codemirror.markText({ line: 0, ch: 4 }, { line: 0, ch: 7 }, { className: 'found' })
    expect(document.querySelector('.found')!.textContent).toBe('two')
    codemirror.replaceRange('a\n', { line: 0, ch: 0 })
    expect(mark.find()).toEqual({ from: { line: 1, ch: 4 }, to: { line: 1, ch: 7 } })
    codemirror.setValue('')
    expect(mark.find()).toBeUndefined()
  })
})

describe('what the text is', () => {
  it('knows headings, code and links', () => {
    const { codemirror } = start('# A\n\nx `c` [w](https://example.org)\n\n```\n# no\n```')
    expect(codemirror.isHeading(0)).toBe(true)
    expect(codemirror.isHeading(5)).toBe(false)
    expect(codemirror.inCodeSpan({ line: 2, ch: 3 })).toBe(true)
    expect(codemirror.inCodeSpan({ line: 2, ch: 1 })).toBe(false)
    expect(codemirror.inLink({ line: 2, ch: 7 })).toBe(true)
  })

  it('shows the formats at the caret on the tools', () => {
    const { codemirror } = start('## Title\n\n**bold** text')
    codemirror.setCursor({ line: 2, ch: 4 })
    expect(button('bold').classList.contains('active')).toBe(true)
    expect(button('heading').classList.contains('active')).toBe(false)
    codemirror.setCursor({ line: 0, ch: 5 })
    expect(button('bold').classList.contains('active')).toBe(false)
    expect(button('heading').classList.contains('active')).toBe(true)
  })

  it('underlines the words of a link, a bare address and the link to a record, not the address behind the words', () => {
    localStorage.setItem('prks.ui.notesMode', 'source')
    start('[words](https://example.org) https://example.com [[work:W-1|File]] [no link]')
    expect([...document.querySelectorAll('.cm-link')].map((link) => link.textContent)).toEqual([
      '[words]', 'https://example.com', '[[work:W-1|File]]',
    ])
    expect(document.querySelector('.cm-url')!.textContent).toBe('(https://example.org)')
  })
})

describe('keys', () => {
  it('formats with the tools, and not while the preview covers the text or a Reader looks at it', () => {
    const editor = start('word')
    editor.codemirror.setSelection({ line: 0, ch: 0 }, { line: 0, ch: 4 })
    expect(press('b', { ctrlKey: true }).defaultPrevented).toBe(true)
    expect(editor.value()).toBe('**word**')
    press('b', { ctrlKey: true })
    expect(editor.value()).toBe('word')
    editor.togglePreview()
    press('b', { ctrlKey: true })
    expect(editor.value()).toBe('word')
    editor.togglePreview()
    editor.codemirror.setReadOnly(true)
    press('b', { ctrlKey: true })
    expect(editor.value()).toBe('word')
  })

  it('starts no line in a read-only note', () => {
    const editor = start('word')
    editor.codemirror.setReadOnly(true)
    press('Enter')
    expect(editor.value()).toBe('word')
    expect(content().getAttribute('contenteditable')).toBe('false')
    editor.codemirror.setReadOnly(false)
    expect(content().getAttribute('contenteditable')).toBe('true')
  })

  it('takes no typing, deleting or Undo while the preview covers the text', () => {
    const editor = start('word')
    editor.codemirror.replaceRange('!', { line: 0, ch: 4 })
    editor.codemirror.setCursor({ line: 0, ch: 5 })
    editor.togglePreview()
    expect(editor.codemirror.isReadOnly()).toBe(false)
    press('Backspace')
    press('Enter')
    press('z', { ctrlKey: true })
    expect(editor.value()).toBe('word!')
    press('p', { ctrlKey: true })
    expect(editor.isPreviewActive()).toBe(false)
    press('Backspace')
    expect(editor.value()).toBe('word')
  })

  it.each([
    ['i', 'see file_name now', 4, 13, 'see *file_name* now', 'file_name'],
    ['i', '*a file_name b*', 12, 12, 'a file_name b', ''],
    ['i', '_a_ and _b_', 0, 11, '*a and b*', 'a and b'],
    ['b', '2 ** 3 and **b**', 0, 16, '**2 ** 3 and b**', '2 ** 3 and b'],
    ['b', '***both***', 5, 5, '*both*', ''],
    ['i', '***both***', 5, 5, '**both**', ''],
    ['b', '**a\nb**', 5, 5, 'a\nb', ''],
    ['b', '', 0, 0, '****', ''],
    ['e', '*a* b', 5, 5, '*a* b', ''],
    ['e', '-5 and', 6, 6, '-5 and', ''],
    ['e', '## a # b', 8, 8, 'a # b', ''],
  ])('keeps the letters of the text when Mod+%s formats %j', (key, text, from, to, next, selected) => {
    const { codemirror, value } = start(text)
    codemirror.setSelection(codemirror.posFromIndex(from), codemirror.posFromIndex(to))
    press(key, { ctrlKey: true })
    expect(value()).toBe(next)
    expect(codemirror.getSelection()).toBe(selected)
    codemirror.undo()
    expect(value()).toBe(text)
  })

  it.each([
    ['a [b \\[c d](x "y") e', 9, 9, 'a b \\[c d e', ''],
    ['[a](x) and [b](y)', 12, 13, '[a](x) and b', 'b'],
    ['<https://a.b>', 5, 5, 'https://a.b', ''],
    ['a b', 2, 3, 'a [b](https://)', 'b'],
  ] as const)('keeps the words of the link %j', (text, from, to, next, selected) => {
    const { codemirror, value } = start(text)
    codemirror.setSelection(codemirror.posFromIndex(from), codemirror.posFromIndex(to))
    toggleLink(codemirror, 'link')
    expect(value()).toBe(next)
    expect(codemirror.getSelection()).toBe(selected)
  })

  it('takes the marks of a code span away, and no other backtick', () => {
    const { codemirror, value } = start('a ``b ` c`` d')
    codemirror.setCursor({ line: 0, ch: 8 })
    press('c', { ctrlKey: true, altKey: true })
    expect(value()).toBe('a b ` c d')
    expect(codemirror.getCursor()).toEqual({ line: 0, ch: 6 })
  })

  it.each([
    ['a shorter fence inside', '````md\n```\nsample\n```\n````\nend', 2, '```\nsample\n```\nend'],
    ['on the closing fence', '~~~\na\n~~~\n```\nb\n```', 2, 'a\n```\nb\n```'],
    ['no closing fence', '```\na\nb', 1, 'a\nb'],
    ['in an item of a list', '- ```\n  a\n  ```', 1, '- \n  a'],
    ['in a quote', '> ```\n> a\n> ```\nend', 1, '> a\nend'],
    ['indented', 'a\n\n    b\n\n    c\n\nd', 2, 'a\n\nb\n\nc\n\nd'],
  ])('takes only the fences of the code block away: %s', (_name, text, line, left) => {
    const { codemirror, value } = start(text)
    codemirror.setCursor({ line, ch: 0 })
    press('c', { ctrlKey: true, altKey: true })
    expect(value()).toBe(left)
  })

  it.each([
    ['2027.01.01', '2027.01.01\n'], ['3.14', '3.14\n'], ['2027.', '2027.\n'],
    ['9. a', '9. a\n10. '], ['1) a', '1) a\n2) '], ['1. ', '\n'], ['- [X] a', '- [X] a\n- [ ] '],
  ])('continues a list after %j, not a number', (text, next) => {
    const { codemirror, value } = start(text)
    codemirror.setCursor({ line: 0, ch: 99 })
    press('Enter')
    expect(value()).toBe(next)
  })

  it.each([
    ['1. a\n2. b\n3. c', '1. a\n2. \n3. b\n4. c'],
    ['1. a\n10. b\n11. c', '1. a\n2. \n10. b\n11. c'],
    ['1. a\n2. b\n10. c', '1. a\n2. \n3. b\n10. c'],
    ['1. a\n1. b', '1. a\n2. \n3. b'],
  ])('counts on behind a new item in %j, and keeps a number that is higher', (before, after) => {
    const { codemirror } = start(before)
    codemirror.setCursor({ line: 0, ch: 99 })
    press('Enter')
    expect(codemirror.getValue()).toBe(after)
  })

  it('gives the keys of its owner the editor', () => {
    const own = vi.fn()
    const editor = start('', { keys: { 'Shift-Alt-ArrowRight': own } })
    press('ArrowRight', { shiftKey: true, altKey: true })
    expect(own).toHaveBeenCalledWith(editor)
    expect(editor.keys).toContain('Shift-Alt-ArrowRight')
    expect(editor.keys).toContain('Mod-b')
  })

  it.each([
    ['- one', '- one\n- '],
    ['  * one', '  * one\n  * '],
    ['3. one', '3. one\n4. '],
    ['- [x] one', '- [x] one\n- [ ] '],
    ['> one', '> one\n> '],
    ['one', 'one\n'],
    ['- one\n- ', '- one\n\n'],
    ['- [ ] see `a`', '- [ ] see `a`\n- [ ] '],
    ['1. [x] one', '1. [x] one\n2. [ ] '],
    ['1. a\n2. [ ] ', '1. a\n\n'],
    ['> [ ] a', '> [ ] a\n> '],
  ])('goes on with the list %j on Enter', (before, after) => {
    const { codemirror } = start(before)
    codemirror.setCursor({ line: codemirror.lastLine(), ch: 99 })
    press('Enter')
    expect(codemirror.getValue()).toBe(after)
  })

  it('makes no list item inside a code span or a code block', () => {
    const { codemirror } = start('- `a b`\n\n```\n- c\n```')
    codemirror.setCursor({ line: 3, ch: 3 })
    press('Enter')
    codemirror.setCursor({ line: 0, ch: 4 })
    press('Enter')
    expect(codemirror.getValue()).toBe('- `a\n b`\n\n```\n- c\n\n```')
  })

  it('formats no line that the selection only reaches', () => {
    const { codemirror } = start('First\nSecond')
    codemirror.setSelection({ line: 0, ch: 0 }, { line: 1, ch: 0 })
    setHeading(codemirror, 2)
    expect(codemirror.getValue()).toBe('## First\nSecond')
    toggleLines(codemirror, 'quote')
    expect(codemirror.getValue()).toBe('> ## First\nSecond')
  })

  it.each([
    ['ordered-list', 'Read\nWrite'], ['unordered-list', '* Read\n* Write'],
  ] as const)('knows numbers with a parenthesis when %s is chosen', (format, after) => {
    const { codemirror } = start('1) Read\n2) Write')
    codemirror.setSelection({ line: 0, ch: 3 }, { line: 1, ch: 4 })
    toggleLines(codemirror, format)
    expect(codemirror.getValue()).toBe(after)
  })

  it('leaves Tab to the page', () => {
    start('a')
    expect(press('Tab').defaultPrevented).toBe(false)
  })
})

describe('preview and full screen', () => {
  it('shows the note, and only one of the two previews', () => {
    const editor = start('text')
    button('preview').click()
    expect(document.querySelector('.editor-preview-active')!.textContent).toBe('shown text')
    expect(button('preview').classList.contains('active')).toBe(true)
    expect(document.querySelector('.editor-toolbar')!.classList.contains('disabled-for-preview')).toBe(true)
    editor.value('newer')
    expect(document.querySelector('.editor-preview-active')!.textContent).toBe('shown newer')
    button('side-by-side').click()
    expect(editor.isPreviewActive()).toBe(false)
    expect(editor.isFullscreenActive()).toBe(true)
    editor.codemirror.replaceRange('!', { line: 0, ch: 5 })
    expect(document.querySelector('.editor-preview-active-side')!.textContent).toBe('shown newer!')
  })

  it('gives the page back its scroll when full screen ends, by Escape or with the editor', () => {
    document.body.style.overflow = 'clip'
    const editor = start('text')
    editor.toggleSideBySide()
    expect(document.body.style.overflow).toBe('hidden')
    press('Escape')
    expect(editor.isFullscreenActive()).toBe(false)
    expect(editor.isSideBySideActive()).toBe(false)
    expect(document.body.style.overflow).toBe('clip')
    editor.toggleFullScreen()
    open.pop()
    editor.destroy()
    expect(document.body.style.overflow).toBe('clip')
    document.body.style.removeProperty('overflow')
  })

  it.each([[0, 1], [1, 0]])('gives it back after two editors in full screen', (first, second) => {
    const both = [start('a'), start('b')]
    for (const editor of both) editor.toggleFullScreen()
    both[first]!.toggleFullScreen()
    expect(document.body.style.overflow).toBe('hidden')
    both[second]!.toggleFullScreen()
    expect(document.body.style.overflow).toBe('')
  })
})

describe('suggestions', () => {
  it('lists what its owner offers and lets it put the link in', async () => {
    const pick = vi.fn()
    const suggest = vi.fn((): NoteSuggestions => ({
      from: { line: 0, ch: 2 }, to: { line: 0, ch: 3 },
      list: [{ name: 'Kelp', icon: 'file-text', detail: () => 'Person', pick }],
    }))
    const { codemirror } = start('[[', { suggest })
    codemirror.setCursor({ line: 0, ch: 2 })
    codemirror.focus()
    codemirror.replaceSelection('K', 'type')
    await vi.waitFor(() => expect(document.querySelector('[role=option]')).not.toBeNull())
    const row = document.querySelector('[role=option]')!
    expect(row.textContent).toBe('Kelp, Person')
    press('Enter')
    expect(pick).toHaveBeenCalledWith({ from: { line: 0, ch: 2 }, to: { line: 0, ch: 3 } })
  })

  it('leaves Ctrl+Space to the browser and the input method', () => {
    const { codemirror } = start('word', { suggest: () => null })
    codemirror.focus()
    expect(press(' ', { ctrlKey: true, code: 'Space', keyCode: 32 }).defaultPrevented).toBe(false)
  })
})
