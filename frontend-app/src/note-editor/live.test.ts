import { EditorView } from '@codemirror/view'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openNoteEditor } from './test-support/open-note-editor'
import type { NoteEditor, NoteEditorOptions } from './types'

let editor: NoteEditor
beforeEach(() => localStorage.clear())
afterEach(() => {
  editor.destroy()
  document.body.innerHTML = ''
})

function start(text: string, options: Partial<NoteEditorOptions> = {}): NoteEditor {
  editor = openNoteEditor(text, {
    tools: ['live', 'source', 'preview', 'side-by-side', 'fullscreen'],
    showPreview: (place, shown) => { place.innerHTML = '<p></p>\n'; place.firstElementChild!.textContent = `«${shown}»` },
    ...options,
  })
  return editor
}

const content = () => document.querySelector<HTMLElement>('.cm-content')!
/** The lines as they are seen. */
const lines = () => [...document.querySelectorAll('.cm-line')].map((line) => line.textContent)
function caret(line: number, ch: number): void {
  content().focus()
  editor.codemirror.setCursor({ line, ch })
}
const button = (name: string) => document.querySelector<HTMLButtonElement>(`.editor-toolbar .${name}`)!

describe('Live', () => {
  it.each([
    ['# Head #', 'Head '], ['**b** and *i*', 'b and i'], ['***both***', 'both'], ['~~o~~ `c` ==m==', 'o c m'], ['\\*no\\*', '*no*'],
    ['> quote', 'quote'], ['- item', '•item'], ['7. item', '7. item'], ['---', ''],
    ['see [a](https://b.c "t"), <https://d.e>', 'see «[a](https://b.c "t")», «<https://d.e>»'],
    ['[[argument:A-1|Name]] ![p](x.png) $a*b*c$', '«[[argument:A-1|Name]]» «![p](x.png)» «$a*b*c$»'],
    ['snake_case 2 * 3 [x]', 'snake_case 2 * 3 [x]'], ['[a][b]', '[a][b]'],
  ])('shows %j without its marks', (text, seen) => {
    start(`${text}\n`)
    expect(lines()[0]).toBe(seen)
    expect(editor.value()).toBe(`${text}\n`)
  })

  it.each([
    '$$\na \\\\ b\n$$', '$$\n*a*\n\n- b\n# c\n$$', 'so $$a\n**b** \\\\$$ it', '> $$\n> \\{ x\n> $$', '$$\na\n=\n`b`\n$$',
  ])('shows the formula %j as it is written', (formula) => {
    start(`${formula}\n\n**end**\n`)
    expect(lines().slice(0, -3).join('\n').replace(/^> ?/, '')).toBe(formula.replace(/^> ?/, ''))
    expect(lines().at(-2)).toBe('end')
  })

  it.each([
    ['- a\n\n  ```py\n  if b:\n      c\n    d\n  ```', ['if b:', '    c', '  d']],
    ['1. a\n   - ```\n     if b:\n       c\n     ```', ['if b:', '  c']],
    ['- a\n\n      if b:\n        c', ['if b:', '  c']],
  ])('keeps the indent of the code in the item %j', (text, code) => {
    start(`${text}\n\nend\n`)
    const seen = lines()
    const first = seen.indexOf('if b:')
    expect(seen.slice(first, first + code.length)).toEqual(code)
  })

  it.each([
    ['> ```\n> a\n>   b\n> ```', ['', 'a', '  b', '']],
    ['> | a | b |\n> |---|---|\n> | 1 | 2 |', ['| a | b |', '|---|---|', '| 1 | 2 |']],
    ['> - a\n>   - b\n>     c', ['•a', '◦b', 'c']],
  ])('hides the marks of the quote around %j', (text, seen) => {
    start(`${text}\n\nend\n`)
    expect(lines().slice(0, seen.length)).toEqual(seen)
  })

  it('leaves the definitions of footnotes and of links as they are written', () => {
    start('[^1]: **y**\n[r]: https://x.y\n')
    expect(lines().slice(0, 2)).toEqual(['[^1]: **y**', '[r]: https://x.y'])
  })

  it.each(['=====', '-----'])('hides the line %j under a heading while the caret is elsewhere', (mark) => {
    start(`One\ntwo\n${mark}\n\nend\n`)
    expect(lines().slice(0, 3)).toEqual(['One', 'two', ''])
    for (const line of [0, 1, 2]) {
      caret(line, 0)
      expect(lines()[2]).toBe(mark)
    }
    caret(4, 0)
    expect(lines()[2]).toBe('')
    expect(document.querySelectorAll('[class*="note-live__heading-"]')).toHaveLength(2)
  })

  it('draws a piece again only when it shows something else', async () => {
    let name = 'Moon'
    start('words\n\n[[x]]', { previewHtml: () => name })
    const piece = () => document.querySelector('.note-live__piece')!
    const first = piece()
    caret(0, 2)
    content().dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    await new Promise((done) => { setTimeout(done, 5) })
    expect(piece()).toBe(first)
    editor.refreshNames()
    expect(piece()).toBe(first)
    name = 'Mond'
    const view = EditorView.findFromDOM(content())!
    Object.defineProperty(view, 'composing', { value: true, configurable: true })
    editor.refreshNames()
    expect(piece()).toBe(first)
    Object.defineProperty(view, 'composing', { value: false, configurable: true })
    caret(0, 3)
    expect(piece()).not.toBe(first)
  })

  it('shows the number of a task beside its box', () => {
    start('10. [ ] read\n\nend\n')
    expect(lines()[0]).toBe('10. read')
    document.querySelector<HTMLInputElement>('.note-task__box')!.click()
    expect(editor.value()).toBe('10. [x] read\n\nend\n')
  })

  it('knows a formula as soon as its end is written, and only there', () => {
    start('$$\n\n**a**\n\n')
    expect(lines()[2]).toBe('a')
    editor.codemirror.replaceRange('$$', { line: 4, ch: 0 })
    expect(lines()[2]).toBe('**a**')
    editor.value('`$$`\n**a**\n`$$`\n')
    expect(lines()[1]).toBe('a')
    editor.value('```a$$\nb\n```\n**a** $$\n')
    expect(lines()[3]).toBe('a $$')
    editor.value('x $$ y\n\n**a** $$ z\n')
    expect(lines()[2]).toBe('a $$ z')
  })

  it('marks no words when a third sign follows, also at the greatest length', () => {
    const words = 'a'.repeat(1996)
    start(`==${words}===`)
    expect(lines()[0]).toBe(`==${words}===`)
    editor.value(`==${words}==`)
    expect(lines()[0]).toBe(words)
  })

  it('shows the marks of what the caret is at, and hides them behind it', () => {
    start('one **two** and *three* [[x]]')
    caret(0, 6)
    expect(lines()).toEqual(['one **two** and three «[[x]]»'])
    caret(0, 2)
    expect(lines()).toEqual(['one two and three «[[x]]»'])
    caret(0, 24)
    expect(lines()).toEqual(['one two and three [[x]]'])
    content().blur()
  })

  it('shows all marks of a selection only at its two ends', () => {
    start('**a**\n**b**\n**c**')
    content().focus()
    editor.codemirror.setSelection({ line: 0, ch: 0 }, { line: 2, ch: 5 })
    expect(lines()).toEqual(['**a**', 'b', '**c**'])
    expect(editor.codemirror.getSelection()).toBe('**a**\n**b**\n**c**')
  })

  it('keeps its marks where they are while the pointer is down', async () => {
    start('**a** b')
    content().focus()
    editor.codemirror.setCursor({ line: 0, ch: 7 })
    content().dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
    editor.codemirror.setCursor({ line: 0, ch: 2 })
    expect(lines()).toEqual(['a b'])
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    await new Promise((done) => { setTimeout(done, 5) })
    expect(lines()).toEqual(['**a** b'])
  })

  it('shows a code block as one, with its fences while the caret is in it', () => {
    start('a\n\n```js\n*x*\n```\n')
    expect(lines()).toEqual(['a', '', '', '*x*', '', ''])
    expect(document.querySelectorAll('.note-live__code')).toHaveLength(3)
    caret(3, 0)
    expect(lines()).toEqual(['a', '', '```js', '*x*', '```', ''])
  })

  it('shows the levels of a list without moving the words when the mark is written', () => {
    start('- a\n  - b\n    more\n1. c')
    expect(lines()).toEqual(['•a', '◦b', 'more', '1. c'])
    expect(document.querySelectorAll('.cm-line.note-live__item-2')).toHaveLength(2)
    caret(1, 4)
    expect(lines()[1]).toBe('◦b')
    caret(1, 3)
    expect(lines()[1]).toBe('  - b')
    expect(document.querySelector('.cm-line:nth-child(2) .note-live__mark')!.textContent).toBe('  - ')
  })

  it('ticks a task with Undo, and not for a Reader', () => {
    start('- [ ] read\n- [X] check')
    const box = () => [...document.querySelectorAll<HTMLInputElement>('.note-task__box')]
    expect(box().map(({ checked, ariaLabel }) => [checked, ariaLabel ?? ''])).toHaveLength(2)
    expect(box().map(({ checked }) => checked)).toEqual([false, true])
    box()[1]!.click()
    expect(editor.value()).toBe('- [ ] read\n- [ ] check')
    box()[0]!.click()
    expect(editor.value()).toBe('- [x] read\n- [ ] check')
    expect(document.querySelector('.note-task__text--done')!.textContent).toBe('read')
    editor.codemirror.undo()
    expect(editor.value()).toBe('- [ ] read\n- [ ] check')
    editor.codemirror.setReadOnly(true)
    expect(box().map(({ disabled }) => disabled)).toEqual([true, true])
  })

  it('shows the marks around a found place', () => {
    start('a [words](https://kelp.org) b')
    const mark = editor.codemirror.markText({ line: 0, ch: 18 }, { line: 0, ch: 22 }, { className: 'hit' })
    expect(document.querySelector('.hit')!.textContent).toBe('kelp')
    mark.clear()
    expect(lines()).toEqual(['a «[words](https://kelp.org)» b'])
  })

  it('draws the names of links again when they are known', () => {
    let name = 'id'
    start('see [[x]]', { previewHtml: () => name, showPreview: (place, shown) => { place.textContent = shown } })
    name = 'Kelp'
    editor.refreshNames()
    expect(lines()).toEqual(['see Kelp'])
  })
})

describe('the modes', () => {
  it('change what is seen and never the note', () => {
    start('**a**')
    let changes = 0
    editor.codemirror.on('change', () => { changes += 1 })
    expect(editor.mode()).toBe('live')
    button('source').click()
    expect(lines()).toEqual(['**a**'])
    button('preview').click()
    expect(editor.isPreviewActive()).toBe(true)
    button('live').click()
    expect(lines()).toEqual(['a'])
    expect([...document.querySelectorAll('[aria-pressed="true"]')]).toEqual([button('live')])
    expect(changes).toBe(0)
    expect(editor.codemirror.changeGeneration()).toBe(0)
  })

  it.each(['live', 'source', 'preview'] as const)('opens the next note in %s, as chosen', (mode) => {
    start('**a**')
    button(mode === 'live' ? 'source' : 'live').click()
    button(mode).click()
    editor.destroy()
    start('**b**')
    expect(editor.mode()).toBe(mode)
    editor.destroy()
    start('')
    expect(editor.mode()).toBe(mode === 'preview' ? 'live' : mode)
  })

  it('leaves the preview to the mode before it', () => {
    start('**a**')
    button('source').click()
    button('preview').click()
    button('preview').click()
    expect(editor.mode()).toBe('source')
  })

  it('takes a mode that PRKS did not write for Live', () => {
    localStorage.setItem('prks.ui.notesMode', '{"x":1}')
    expect(start('a').mode()).toBe('live')
  })

  it('does not keep a preview that the app opened by itself', () => {
    start('a').togglePreview()
    editor.destroy()
    expect(start('a').mode()).toBe('live')
  })
})
