import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { textChanges, type TextChange } from './text-changes'

function apply(text: string, changes: readonly TextChange[]): string {
  return changes.reduce((now, change) => now.slice(0, change.from) + change.text + now.slice(change.to), text)
}

describe('textChanges', () => {
  it('leaves the lines between two changes alone', () => {
    const old = 'one\ntwo\nthree\nfour\nfive\n'
    const next = 'ONE\ntwo\nthree\nfour\nfive and more\n'
    expect(textChanges(old, next)).toEqual([
      { from: 23, to: 23, text: ' and more' },
      { from: 0, to: 3, text: 'ONE' },
    ])
  })

  it('has no change for equal texts', () => {
    expect(textChanges('a\nb', 'a\nb')).toEqual([])
  })

  it('changes a very long rewritten text as one part', () => {
    const lines = (word: string): string => Array.from({ length: 2100 }, (_, n) => `${word} ${n}`).join('\n')
    const changes = textChanges('same\n' + lines('old'), 'same\n' + lines('new'))
    expect(changes).toHaveLength(1)
    expect(apply('same\n' + lines('old'), changes)).toBe('same\n' + lines('new'))
  })

  it('always gives the new text', () => {
    const text = fc.array(fc.constantFrom('a', 'b', 'ab', '', 'ć'), { maxLength: 12 }).map(lines => lines.join('\n'))
    fc.assert(fc.property(text, text, (old, next) => {
      expect(apply(old, textChanges(old, next))).toBe(next)
    }))
  })
})
