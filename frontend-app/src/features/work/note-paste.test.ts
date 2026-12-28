import { describe, expect, it, vi } from 'vitest'
import { pasteIntoNote, type PasteEditor } from './note-paste'

/** `«` and `»` in a note stand for the selection, `|` for the caret. */
function paste(note: string, data: Record<string, string>, reading = false): string | null {
  const from = note.search(/[«|]/)
  const bare = note.replace(/[«»|]/g, '')
  const to = note.includes('»') ? note.indexOf('»') - 1 : from
  const at = (offset: number) => {
    const lines = bare.slice(0, offset).split('\n')
    return { line: lines.length - 1, ch: lines.at(-1)!.length }
  }
  let result: string | null = null
  const cm: PasteEditor = {
    getCursor: (which) => at(which === 'to' ? to : from),
    getLine: (line) => bare.split('\n')[line]!,
    getTokenAt: ({ line, ch }) => {
      const row = bare.split('\n')[line]!
      const label = /\[[^\]]*\](?=\()/.exec(row)
      if (label && ch > label.index && ch <= label.index + label[0].length) return { type: 'link' }
      if (row.startsWith('    ')) return { type: 'comment' }
      for (const span of row.matchAll(/(`+)(.+?)\1/g)) {
        if (ch <= span.index || ch > span.index + span[0].length) continue
        const mark = ch <= span.index + span[1]!.length || ch > span.index + span[0].length - span[1]!.length
        return { type: mark ? 'formatting formatting-code comment' : 'comment' }
      }
      return { type: null }
    },
    isReadOnly: () => reading,
    getSelection: () => bare.slice(from, to),
    listSelections: () => [{}],
    replaceSelection: (text) => { result = bare.slice(0, from) + text + bare.slice(to) },
    scrollIntoView: vi.fn(),
  }
  const done = pasteIntoNote(cm, { getData: (type: string) => data[type] ?? '' } as DataTransfer)
  expect(done).toBe(result !== null)
  return result
}
const url = { 'text/plain': 'https://example.org/a_(b)' }

describe('pasting into a note', () => {
  it('makes a link of an address over selected words', () => {
    expect(paste('See «this page» now', url)).toBe('See [this page](https://example.org/a_%28b%29) now')
    expect(paste('See «this »now', { ...url, 'text/html': '<a href="https://example.org/">x</a>' })).toBe('See [this](https://example.org/a_%28b%29) now')
  })

  it('inserts only the address where a link would be wrong', () => {
    expect(paste('See | now', url)).toBeNull()
    expect(paste('«https://example.org/»', url)).toBeNull()
    expect(paste('[a](«b»)', url)).toBeNull()
    expect(paste('[«a»](https://example.org/)', url)).toBeNull()
    expect(paste('«a\nb»', url)).toBeNull()
    expect(paste('`«a»`', url)).toBeNull()
    expect(paste('«word»', { 'text/plain': 'javascript:alert(1)' })).toBeNull()
  })

  it('keeps the format, and sets blocks apart from the text around them', () => {
    expect(paste('A | c', { 'text/plain': 'b', 'text/html': '<b>b</b>' })).toBe('A **b** c')
    expect(paste('A |c', { 'text/plain': 'b ', 'text/html': '<b>b </b>' })).toBe('A **b** c')
    expect(paste('A|c', { 'text/plain': ' b', 'text/html': '<b> b</b>' })).toBe('A **b**c')
    expect(paste('A |c', { 'text/plain': 'T', 'text/html': '<h2>T</h2>' })).toBe('A \n\n## T\n\nc')
    expect(paste('A | c', { 'text/plain': '', 'text/html': '<hr>' })).toBe('A \n\n---\n\n c')
    expect(paste('A\n\n|', { 'text/plain': 'T', 'text/html': '<h2>T</h2>' })).toBe('A\n\n## T')
  })

  it('changes nothing in a note that is only read', () => {
    expect(paste('A |', { 'text/plain': 'b', 'text/html': '<b>b</b>' }, true)).toBeNull()
  })

  it('pastes plain text into code', () => {
    const html = { 'text/plain': 'b', 'text/html': '<b>b</b>' }
    expect(paste('```\n|\n```', html)).toBeNull()
    expect(paste('> ```\n> |\n> ```', html)).toBeNull()
    expect(paste('- ```\n  |', html)).toBeNull()
    expect(paste('a `x|`', html)).toBeNull()
    expect(paste('a ``|x``', html)).toBeNull()
    expect(paste('    code|', html)).toBeNull()
    expect(paste('    ```\n    code\n\na |', html)).toBe('    ```\n    code\n\na **b**')
    expect(paste('> ```\n> code\n\na |', html)).toBe('> ```\n> code\n\na **b**')
    expect(paste('|    code', html)).toBeNull()
    expect(paste('`x`| y', html)).toBe('`x`**b** y')
    expect(paste('|`x`', html)).toBe('**b**`x`')
    expect(paste('```\na\n```\n|', html)).toBe('```\na\n```\n**b**')
  })
})
