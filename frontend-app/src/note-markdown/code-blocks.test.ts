import { expect, it } from 'vitest'
import { inCodeBlock } from './code-blocks'

/** The lines of the note that are code, by number. */
function code(...lines: string[]): number[] {
  return lines.flatMap((_, at) => (inCodeBlock((line) => lines[line], at) ? [at] : []))
}

it('finds the lines of a fenced sample, with the line that ends it', () => {
  expect(code('a', '```js', '- b', '', '```', 'c')).toEqual([2, 3, 4])
  expect(code('~~~~', '~~~', '```', '~~~~~', 'a')).toEqual([1, 2, 3])
  expect(code('``` a`b', 'c')).toEqual([])
  expect(code('- a', '  ~~~', '  - b', '  ~~~', '- c')).toEqual([2, 3])
  expect(code('1. ```', '   a', '   ```', '2. b')).toEqual([1, 2])
  expect(code('> ```', '> > a', '> ```', '> b')).toEqual([1, 2])
  expect(code('> > ```', '> > a', '>>b', '> > ```', '> > c')).toEqual([1, 2, 3])
})

it('ends an open sample with the quote or the list item around it', () => {
  expect(code('> ```', '> a', 'b', '- c')).toEqual([1])
  expect(code('- ```', '  a', '', '- b', '', 'c')).toEqual([1, 2])
})

it('finds a sample that stands four columns in', () => {
  expect(code('    ```', '    a', '', 'b')).toEqual([0, 1])
  expect(code('a', '    b', '', '    c')).toEqual([3])
  expect(code('- a', '', '  b', '', '      c', '', '    d')).toEqual([4])
  expect(code('- a', '', '\t\tb')).toEqual([2])
  expect(code('# a', '    b')).toEqual([1])
  expect(code('>     a', '> b')).toEqual([0])
})
