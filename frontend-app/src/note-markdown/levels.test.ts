import { describe, expect, it } from 'vitest'
import { canMoveNoteLevel, moveNoteLevel } from './levels'
import { noteText } from './test-support/note-text'

function moved(text: string, step: 1 | -1, from: number, to = from): string | null {
  const note = noteText(text, from, to)
  if (!canMoveNoteLevel(note, step)) return null
  moveNoteLevel(note, step)
  return note.text()
}

describe('the level of a list item or a quote', () => {
  it('goes under the item above, at the start of its text', () => {
    expect(moved('- a\n- b', 1, 1)).toBe('- a\n  - b')
    expect(moved('1. a\n2. b', 1, 1)).toBe('1. a\n   1. b')
    expect(moved('10. [ ] a\n- [ ] b', 1, 1)).toBe('10. [ ] a\n    - [ ] b')
    expect(moved('> - a\n> - b', 1, 1)).toBe('> - a\n>   - b')
  })

  it('stays when no item above can hold it', () => {
    expect(moved('- a', 1, 0)).toBeNull()
    expect(moved('- a\n  - b', 1, 1)).toBeNull()
    expect(moved('Text\n- a', 1, 1)).toBeNull()
    expect(moved('- a\n\nText\n\n- b', 1, 4)).toBeNull()
    expect(moved('> - a\n- b', 1, 1)).toBeNull()
  })

  it('goes back to the level of the item that holds it', () => {
    expect(moved('1. a\n   - b\n     - c', -1, 2)).toBe('1. a\n   - b\n   - c')
    expect(moved('1. a\n   - b', -1, 1)).toBe('1. a\n- b')
    expect(moved('- a', -1, 0)).toBeNull()
  })

  it('takes the selected items and the items under them along', () => {
    expect(moved('- a\n- b\n  - c\n    more\n- d', 1, 1)).toBe('- a\n  - b\n    - c\n      more\n- d')
    expect(moved('- a\n- b\n- c\n- d', 1, 1, 2)).toBe('- a\n  - b\n  - c\n- d')
  })

  it('takes along what stands after an empty line', () => {
    expect(moved('- a\n- b\n\n  - c\n\n  more\n\n- d', 1, 1)).toBe('- a\n  - b\n\n    - c\n\n    more\n\n- d')
    expect(moved('- a\n- b\n  - c\n  - d', 1, 1, 2)).toBe('- a\n  - b\n    - c\n    - d')
    expect(moved('- a\n- b\n\n - c', 1, 1)).toBe('- a\n  - b\n\n - c')
    expect(moved('> - a\n> - b\n>\n>   - c', 1, 1)).toBe('> - a\n>   - b\n>\n>     - c')
  })

  it('takes a quote inside the item along', () => {
    expect(moved('- a\n- b\n  > quote\n  - c', 1, 1)).toBe('- a\n  - b\n    > quote\n    - c')
    expect(moved('- a\n  > quote\n- b', 1, 2)).toBe('- a\n  > quote\n  - b')
    expect(moved('- a\n- b\n\n> quote', 1, 1)).toBe('- a\n  - b\n\n> quote')
  })

  it('keeps what stands under an item whose number gets longer or shorter', () => {
    expect(moved('9. a\n   1. b\n      - c', -1, 1)).toBe('9. a\n10. b\n    - c')
    expect(moved('9. a\n10. b\n    - c', 1, 1)).toBe('9. a\n   1. b\n      - c')
  })

  it('moves each selected item from its own level', () => {
    expect(moved('- a\n  - b\n- c\n  - d', -1, 1, 2)).toBe('- a\n- b\n- c\n  - d')
    expect(moved('- a\n  - b\n- c\n  - d', 1, 1, 2)).toBe('- a\n  - b\n  - c\n    - d')
  })

  it('takes along a paragraph that goes on without an indent, and what follows it', () => {
    expect(moved('- a\n- b\ncontinued\n  - c', 1, 1)).toBe('- a\n  - b\n  continued\n    - c')
    expect(moved('- a\ncontinued\n- b', 1, 2)).toBe('- a\ncontinued\n  - b')
    expect(moved('- a\n- b\n# Heading', 1, 1)).toBe('- a\n  - b\n# Heading')
    expect(moved('- a\n- # Heading\nOutside', 1, 1)).toBe('- a\n  - # Heading\nOutside')
    expect(moved('- a\n- - # Heading\nOutside', 1, 1)).toBe('- a\n  - - # Heading\nOutside')
  })

  it('leaves the line where a selection only ends', () => {
    const note = noteText('- a\n- b\n- c', 1, 2, 0)
    moveNoteLevel(note, 1)
    expect(note.text()).toBe('- a\n  - b\n- c')
  })

  it('does not change the text of a code sample', () => {
    expect(moved('- a\n- b\n  ```\n  -\tcode\n  ```\n  -\tc', 1, 1)).toBe('- a\n  - b\n    ```\n    -\tcode\n    ```\n    - c')
    expect(moved('- a\n- b\n\n      -\tcode\n\n  -\tc', 1, 1)).toBe('- a\n  - b\n\n        -\tcode\n\n    - c')
    expect(moved('- a\n- b\n  - c\n\n        -\tcode', 1, 1)).toBe('- a\n  - b\n    - c\n\n          -\tcode')
  })

  it('keeps the tabs at the start of a code sample', () => {
    expect(moved('- a\n- b\n  ~~~make\n  \t\ttarget\n  ~~~', 1, 1)).toBe('- a\n  - b\n    ~~~make\n    \t\ttarget\n    ~~~')
    expect(moved('- a\n  - b\n    ~~~\n\t\tcode\n    ~~~', -1, 1)).toBe('- a\n- b\n  ~~~\n  \tcode\n  ~~~')
    expect(moved('- a\n- b\n  ~~~\n\tcode\n  ~~~', 1, 1)).toBe('- a\n  - b\n    ~~~\n      code\n    ~~~')
    expect(moved('> - a\n> - b\n>   ~~~\n>   \tcode\n>   ~~~', 1, 1)).toBe('> - a\n>   - b\n>     ~~~\n>     \tcode\n>     ~~~')
  })

  it('leaves a line inside a code sample alone', () => {
    expect(moved('- a\n- b\n  ~~~\n  - code\n  ~~~', -1, 3)).toBeNull()
    expect(moved('```\n- a\n- b\n```', 1, 2)).toBeNull()
    expect(moved('- a\n\n  ```\n  - b\n  ```\n- c', 1, 5)).toBe('- a\n\n  ```\n  - b\n  ```\n  - c')
  })

  it('writes a tab after the mark as spaces', () => {
    expect(moved('- a\n  -\tb\n    - c', -1, 1)).toBe('- a\n- b\n  - c')
  })

  it('counts a tab as the columns that it fills', () => {
    expect(moved('- a\n\t- b\n        - c', -1, 1)).toBe('- a\n- b\n    - c')
    expect(moved('- a\n- b\n\t- c', 1, 1)).toBe('- a\n  - b\n      - c')
    expect(moved('1.\ta\n2. b', 1, 1)).toBe('1.\ta\n    1. b')
  })

  it('numbers the items it moves', () => {
    expect(moved('1. a\n   1. b\n2. c\n3. d', 1, 2, 3)).toBe('1. a\n   1. b\n   2. c\n   3. d')
    expect(moved('4. a\n   1. b\n   2. c', -1, 2)).toBe('4. a\n   1. b\n5. c')
  })

  it('changes the depth of a quote', () => {
    expect(moved('> a\n> b', 1, 0, 1)).toBe('> > a\n> > b')
    expect(moved('> > a', -1, 0)).toBe('> a')
    expect(moved('> a', -1, 0)).toBe('a')
  })

  it('leaves other text alone', () => {
    expect(moved('Text', 1, 0)).toBeNull()
    expect(moved('# Heading', 1, 0)).toBeNull()
    expect(moved('    code', -1, 0)).toBeNull()
  })

  it('closes a code sample only at a line that has nothing after the fence', () => {
    expect(moved('- a\n- b\n  ~~~\n  ~~~not-a-close\n  -\tcode\n  ~~~', 1, 1))
      .toBe('- a\n  - b\n    ~~~\n    ~~~not-a-close\n    -\tcode\n    ~~~')
  })

  it('keeps a quote in its item', () => {
    expect(moved('- a\n  > b\n  > c\n- d', 1, 1, 2)).toBe('- a\n  > > b\n  > > c\n- d')
    expect(moved('- a\n  > > b\n- d', -1, 1)).toBe('- a\n  > b\n- d')
    expect(moved('- a\n  > b\ngoes on', 1, 1, 2)).toBe('- a\n  > > b\n  > goes on')
  })

  it('goes past a line that goes on without the mark of its quote', () => {
    expect(moved('> - a\n> - b\nlazy\n>   - c', 1, 1)).toBe('> - a\n>   - b\nlazy\n>     - c')
    expect(moved('> - a\nlazy\n> - b', 1, 2)).toBe('> - a\nlazy\n>   - b')
    expect(moved('> - a\n> - b\n- c', 1, 1)).toBe('> - a\n>   - b\n- c')
  })

  it('takes a quote only from the lines that stand in it', () => {
    expect(moved('> > quote\n> ~~~\n> > literal\n> ~~~', -1, 0, 3)).toBe('> quote\n> ~~~\n> > literal\n> ~~~')
    expect(moved('> > quote\n>\n> > ~~~\n> > > literal\n> > ~~~\n> b', -1, 0, 5)).toBe('> quote\n>\n> ~~~\n> > literal\n> ~~~\n> b')
    expect(moved('> quote\n\n~~~\n> literal\n~~~', -1, 0, 4)).toBe('quote\n\n~~~\n> literal\n~~~')
    expect(moved('> quote\n\n~~~\n> literal\n~~~', 1, 0, 4)).toBe('> > quote\n> \n> ~~~\n> > literal\n> ~~~')
  })

  it('finds a quote in items in items, also when they stand in a quote', () => {
    expect(moved('- a\n  - b\n    > c\n    > d', 1, 2, 3)).toBe('- a\n  - b\n    > > c\n    > > d')
    expect(moved('- a\n  - b\n    > c', -1, 2)).toBe('- a\n  - b\n    c')
    expect(moved('- a\n\t- b\n\t  > c', 1, 2)).toBe('- a\n\t- b\n\t  > > c')
    expect(moved('> - a\n>   - b\n>     > c', 1, 2)).toBe('> - a\n>   - b\n>     > > c')
    expect(moved('> - a\n>   > b', -1, 1)).toBe('> - a\n>   b')
    expect(moved('- a\n\n      > code', 1, 2)).toBeNull()
    expect(moved('    > code', 1, 0)).toBeNull()
  })

  it('counts a tab after the mark of a quote from the place where it stands', () => {
    expect(moved('>\t-\ta\n>\t- b', 1, 1)).toBe('>\t-\ta\n>       - b')
    expect(moved('>\t- a\n>\t- b', 1, 1)).toBe('>\t- a\n>     - b')
    expect(moved('>\t- a\n>     - b', -1, 1)).toBe('>\t- a\n>   - b')
    expect(moved('>- a\n>- b', 1, 1)).toBe('>- a\n>   - b')
  })

  it('finds a code sample in a quote in an item, and in an item in a quote', () => {
    const note = '- > ~~~\n  > - first\n  > - second\n  > ~~~\n- a\n- b'
    expect(moved(note, 1, 2)).toBeNull()
    expect(moved(note, 1, 5)).toBe(note.replace('- b', '  - b'))
    expect(moved('> - ~~~\n>   - first\n>   - second\n>   ~~~', 1, 2)).toBeNull()
  })

  it('leaves a paragraph right after an indented code sample where it is', () => {
    expect(moved('- a\n- b\n\n      code\noutside', 1, 1)).toBe('- a\n  - b\n\n        code\noutside')
  })

  it('leaves the paragraph after an underlined heading where it is', () => {
    for (const line of ['=', '===', '--', '---']) {
      expect(moved(`- a\n- b\n  heading\n  ${line}\noutside`, 1, 1)).toBe(`- a\n  - b\n    heading\n    ${line}\noutside`)
    }
    expect(moved('- a\n- b\ninside', 1, 1)).toBe('- a\n  - b\n  inside')
  })

  it('goes only into an item that is still open there', () => {
    expect(moved('- \n  - a\n  # Heading\n  - b', 1, 3)).toBeNull()
    expect(moved('  - a\n  - b\n  - c', -1, 1)).toBeNull()
  })

  it('finds a code sample after a mark and a tab', () => {
    expect(moved('- a\n-\t~~~\n    - literal\n    ~~~', -1, 2)).toBeNull()
  })

  it('does not change the text of raw HTML', () => {
    const note = '- a\n- b\n  <pre>\n  -\tcode\n\n  - more\n  </pre>'
    expect(moved(note, 1, 1)).toBe('- a\n  - b\n    <pre>\n    -\tcode\n\n    - more\n    </pre>')
    expect(moved(note, -1, 3)).toBeNull()
    expect(moved(note, -1, 5)).toBeNull()
    expect(moved('- a\n  <pre>x</pre>\n- b', 1, 2)).toBe('- a\n  <pre>x</pre>\n  - b')
    expect(moved('- a\n  <!-- one\n  - b\n  -->', -1, 2)).toBeNull()
  })

  it('ends an item after other HTML, whose text is no Markdown until an empty line', () => {
    for (const html of ['<p>inside</p>', '<table>', '</div>', '<b class="x">']) {
      expect(moved(`- a\n- b\n\n  ${html}\noutside`, 1, 1)).toBe(`- a\n  - b\n\n    ${html}\noutside`)
    }
    expect(moved('- a\n- b\n  <p>inside</p>\noutside', 1, 1)).toBe('- a\n  - b\n    <p>inside</p>\noutside')
    expect(moved('- a\n- b\n  <b>\ngoes on', 1, 1)).toBe('- a\n  - b\n    <b>\n  goes on')
    expect(moved('- a\n- <b>bold</b> text\ngoes on', 1, 1)).toBe('- a\n  - <b>bold</b> text\n  goes on')
    expect(moved('- a\n  <div>\n  - b\n  </div>', -1, 2)).toBeNull()
    expect(moved('- a\n  <div>\n\n  - b\n\n  </div>', -1, 3)).toBe('- a\n  <div>\n\n- b\n\n  </div>')
  })

  it('takes a line across the text for no item', () => {
    expect(moved('- a\n- - -', 1, 1)).toBeNull()
  })

  it('takes no number from a code sample', () => {
    expect(moved('1. a\n   ~~~\n   99. literal\n   ~~~\n2. b', 1, 4)).toBe('1. a\n   ~~~\n   99. literal\n   ~~~\n   1. b')
  })

  it('reads each line a few times only, however many items are selected', () => {
    const items = 2_000
    const note = noteText(Array(items).fill('- a').join('\n'), 0, items - 1)
    let reads = 0
    const counted = { ...note, getLine: (at: number) => { reads += 1; return note.getLine(at) } }
    expect(canMoveNoteLevel(counted, -1)).toBe(false)
    expect(reads).toBeLessThan(items * 10)
  })
})
