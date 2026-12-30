import { beforeEach, describe, expect, it } from 'vitest'
import purifySource from '../../../frontend/vendor/dompurify/purify.min.js?raw'
import sanitizeSource from '../../../frontend/js/markdown-sanitize.js?raw'
import { renderNoteMarkdown } from './render'
import { noteText as note } from './test-support/note-text'
import { toggleNoteTask, toggleTaskList } from './tasks'

function show(text: string, editable = true): HTMLElement {
  const root = document.createElement('div')
  root.innerHTML = renderNoteMarkdown(text, { source: text, editable })
  return root
}

beforeEach(() => {
  if (!window.prksSanitizeMarkdownPreviewHtml) {
    new Function(purifySource).call(window)
    new Function(sanitizeSource).call(window)
  }
})

describe('tasks of a note', () => {
  const text = [
    '# Plan', '', '- [x] Read *chapter* 2', '- [ ] Check page 214', '  - [ ] nested', '  - plain', '',
    '> 1. [ ] quoted', '', 'A paragraph', 'of two lines', '', '* [X] loose', '', '  more', '', '* [ ] last',
  ].join('\n')

  it('are locked when the lines of the note and of the shown text differ', () => {
    const root = document.createElement('div')
    root.innerHTML = renderNoteMarkdown('Link\n\n- [ ] a\n- [ ] b', { source: '[[work:W-1|two\nlines]]\n\n- [ ] a\n- [ ] b', editable: true })
    expect(Array.from(root.querySelectorAll('input'), (box) => box.disabled)).toEqual([true, true])
  })

  it('have a box that knows its line and its text', () => {
    const boxes = [...show(text).querySelectorAll<HTMLInputElement>('input')]
    expect(boxes.map((box) => [box.dataset.prksTask, box.hasAttribute('checked'), box.getAttribute('aria-label')])).toEqual([
      ['2', true, 'Read chapter 2'], ['3', false, 'Check page 214'], ['4', false, 'nested'],
      ['7', false, 'quoted'], ['12', true, 'loose'], ['16', false, 'last'],
    ])
    expect(boxes.every((box) => box.type === 'checkbox' && !box.disabled)).toBe(true)
  })

  it('change exactly their own line, and change it back', () => {
    const lines = text.split('\n')
    for (const box of show(text).querySelectorAll<HTMLInputElement>('input')) {
      const line = Number(box.dataset.prksTask)
      const held = note(text)
      expect(toggleNoteTask(held, line, box.dataset.prksTaskText!)).toBe(line)
      const changed = held.text().split('\n')
      expect(changed.filter((now, at) => now !== lines[at])).toHaveLength(1)
      expect(changed[line]).not.toBe(lines[line])
      toggleNoteTask(held, line, changed[line]!)
      expect(held.text().toLowerCase()).toBe(text.toLowerCase())
    }
  })

  it('follow a line that moved, and leave the note alone when it is gone or not the only one', () => {
    const moved = note('new\n- [ ] a')
    expect(toggleNoteTask(moved, 0, '- [ ] a')).toBe(1)
    expect(moved.text()).toBe('new\n- [x] a')
    for (const now of ['- [x] a', '- [ ] a b', 'new\n- [ ] a\n- [ ] a']) {
      const held = note(now)
      expect(toggleNoteTask(held, 5, '- [ ] a')).toBe(-1)
      expect(held.text()).toBe(now)
    }
  })

  it('are shown, but locked, where the note may not change', () => {
    expect(show(text, false).querySelectorAll('input:not([disabled])')).toHaveLength(0)
    const plain = document.createElement('div')
    plain.innerHTML = renderNoteMarkdown('- [ ] definition')
    expect(plain.querySelector('input')?.disabled).toBe(true)
  })

  it('are made from lines and lists by the button, and taken away again', () => {
    const held = note('one\n- two\n\n  3. three\n> four', 0, 4)
    toggleTaskList(held)
    expect(held.text()).toBe('- [ ] one\n- [ ] two\n\n  3. [ ] three\n> - [ ] four')
    toggleTaskList(held)
    expect(held.text()).toBe('- one\n- two\n\n  3. three\n> - four')
  })
})

describe('footnotes of a note', () => {
  it('reads a text of more paragraphs, up to the next line that is not indented', () => {
    const root = show('One[^a].\n\n[^a]: First\n\n  Second\n   \n    Third\nEnd')
    expect([...root.querySelectorAll('.note-footnotes li p')].map((el) => el.childNodes[0]?.textContent?.trim())).toEqual(['First', 'Second', 'Third'])
    expect(root.querySelector('p:not(li p):last-of-type')?.textContent).toBe('End')
  })

  it('reads a very long run of empty lines at once', () => {
    const started = performance.now()
    expect(show(`One[^a].\n\n[^a]: First${'\n   '.repeat(20_000)}\nEnd`).textContent).toContain('End')
    expect(performance.now() - started).toBeLessThan(2000)
  })

  it('are numbered in the order of the text and stand at the end', () => {
    const root = show('One[^b] two[^a] one again[^b].\n\n[^a]: Second\n[^b]: First, see[^c]\n  and more\n[^c]: Third\n[^d]: unused\n\nEnd')
    expect([...root.querySelectorAll('p [data-prks-footnote]')].slice(0, 3).map((el) => el.textContent)).toEqual(['1', '2', '1'])
    const texts = [...root.querySelectorAll('.note-footnotes > li')]
    expect(texts.map((el) => el.textContent!.replace(/\s+/g, ' ').trim())).toEqual(['First, see3and more ↩', 'Second ↩', 'Third ↩'])
    expect(texts.map((el) => el.getAttribute('data-prks-footnote-text'))).toEqual(['1', '2', '3'])
    expect(root.querySelectorAll('[id]')).toHaveLength(0)
    expect(root.lastElementChild?.className).toBe('note-footnotes')
  })

  it('without a text stay as they were typed', () => {
    expect(show('A[^1] and `[^2]`').textContent).toContain('A[^1] and [^2]')
  })
})

describe('formulas and marked words of a note', () => {
  it.each([
    ['costs $5 and $10', []], ['$5-$10', []], ['\\$x$ y', []], ['`$x$`', []], ['a $ b $ c', []],
    ['$x$', ['x']], ['so $\\Box(P \\to Q)$.', ['\\Box(P \\to Q)']], ['$$\na < b\n$$', ['a < b']], ['in $$c$$ line', ['c']],
  ])('%s', (text, formulas) => {
    const root = show(text)
    expect([...root.querySelectorAll('.note-math')].map((el) => el.textContent)).toEqual(formulas)
  })

  it('load KaTeX with the first formula only', () => {
    document.head.replaceChildren()
    show('No formula, $5.')
    expect(document.querySelector('script[src*="katex"]')).toBeNull()
  })

  it('marks words', () => {
    const root = show('a ==marked *word*== and a == b == c, `==code==`')
    expect([...root.querySelectorAll('mark')].map((el) => el.innerHTML)).toEqual(['marked <em>word</em>'])
  })
})

describe('HTML in a note', () => {
  it('cannot make boxes, buttons, ids or scripts', () => {
    const root = show('<input type="checkbox" data-prks-task="0"><button data-prks-footnote="1">x</button><mark id="a" onclick="x()" class="note-task">m</mark><script>x()</script><style>p{}</style>')
    expect(root.querySelector('input, button, script, style, [id], [onclick], [class], [data-prks-task]')).toBeNull()
  })

  it('cannot name an element that PRKS makes', () => {
    expect(show('prks0000x0x\n\n- [ ] a').querySelectorAll('input')).toHaveLength(1)
  })

  it('gives a picture its plain description', () => {
    expect(show('![a $x$ b](/a.png)').querySelector('img')?.alt).toBe('a $x$ b')
  })

  it('opens web links in a new tab and record links here', () => {
    const [web, record] = show('[w](https://example.test/) [r](#/works/W-1)').querySelectorAll('a')
    expect([web!.target, web!.rel, record!.target]).toEqual(['_blank', 'noopener noreferrer', ''])
  })
})

describe('text from right to left', () => {
  it('gives each block its own direction, and other notes stay as they are', () => {
    const blocks = show('# مقدمة\n\nEnglish text.\n\n- كتاب\n\n> اقتباس')
    expect(Array.from(blocks.children, (el) => `${el.tagName} ${el.getAttribute('dir')}`))
      .toEqual(['H1 auto', 'P auto', 'UL auto', 'BLOCKQUOTE auto'])
    // A block inside takes the direction of its list or quote, whose signs stand beside it.
    expect(blocks.querySelector('blockquote p')!.hasAttribute('dir')).toBe(false)
    expect(show('# Увод\n\nΛόγος\n\n- a').querySelector('[dir]')).toBeNull()
  })
})
