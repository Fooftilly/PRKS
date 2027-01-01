import { describe, expect, it } from 'vitest'
import '../../../../frontend/js/research-links.js'
import { canInsert, isLinked, linkedHighlights, matching, noteMarkup, withUnsent, type Highlight, type HighlightWork, type Unsent } from './model'

const row = (more: Partial<Highlight> = {}): Highlight => ({
  id: 'a1', passage_id: '', passage: null, work_id: 'W-1', type: '9', page_index: 3, page_label: 'iv', chapter: null, color: '#ffcd45', meaning: 'claim',
  comment: '', text: 'The *hard* problem', text_state: 'read', revision: 1, ...more,
})
const work: HighlightWork = {
  id: 'W-1', title: 'Facing up', author_text: null, year: '1995', published_date: null,
  linked_people: [{ person_id: 'P-1', role_type: 'Author', credit_name: '', first_name: 'David', last_name: 'Chalmers' }],
}

describe('highlight in a note', () => {
  it('is a quote with author, year, printed page and link', () => {
    expect(noteMarkup(row(), work, false)).toBe('> The \\*hard\\* problem\n>\n> ([[pdf:a1@W-1|Chalmers 1995, p. iv]])')
  })

  it('of a book has the chapter, or the printed page of a Passage', () => {
    expect(noteMarkup(row({ page_label: '', chapter: 'The Harbour' }), work, false)).toContain('|Chalmers 1995, The Harbour]]')
    expect(noteMarkup(row({ page_label: '7', chapter: 'The Harbour' }), work, false)).toContain('|Chalmers 1995, p. 7]]')
  })

  it('has the comment under the quote only when asked', () => {
    const commented = row({ comment: 'Is it?\n# No heading' })
    expect(noteMarkup(commented, work, false)).not.toContain('Is it')
    expect(noteMarkup(commented, work, true)).toMatch(/\]\]\)\n\nIs it\? {2}\n\\# No heading$/)
  })

  it('is known by its link', () => {
    const note = `${noteMarkup(row(), work, false)}\n[[pdf:b2]] [[passage:PS-1|x]]`
    const links = linkedHighlights(note)
    expect([row(), row({ work_id: 'W-2' }), row({ id: 'b2', work_id: 'W-2' })].map((each) => isLinked(links, each)))
      .toEqual([true, false, true])
  })

  it('needs a text that PRKS has read', () => {
    expect([row(), row({ text_state: 'earlier' }), row({ text: '' }), row({ text: '', text_state: 'unread' }), row({ text: '', text_state: 'failed' })]
      .map(canInsert)).toEqual([true, true, false, false, false])
  })
})

it('shows what this device still sends', () => {
  const rows = [row(), row({ id: 'gone' }), row({ id: 'moved' }), row({ id: 'older', revision: 0 }), row({ work_id: 'W-2' })]
  const change = { gone: false as const, comment: 'new', color: '#1', meaning: 'question', samePlaceAs: 1 }
  const shown = withUnsent(rows, new Map<string, Unsent>([
    ['W-1\na1', change], ['W-1\ngone', { gone: true as const }], ['W-1\nmoved', { ...change, samePlaceAs: null }],
    ['W-1\nolder', change],
  ]))
  expect(shown.map(({ id, work_id, comment, text }) => [id, work_id, comment, text])).toEqual([
    ['a1', 'W-1', 'new', 'The *hard* problem'], ['moved', 'W-1', 'new', ''], ['older', 'W-1', 'new', ''],
    ['a1', 'W-2', '', 'The *hard* problem'],
  ])
})

describe('the search without the server', () => {
  const rows = [
    row({ id: 'bat', text: 'Qualia of the bat', comment: 'Šta je well-known, said O’Neil to Đurić' }),
    row({ id: 'cat', text: '我思故我在', comment: '' }),
  ]
  it.each([
    ['"of the bat"', ['bat']], ['"the of bat"', []], ['the of bat', ['bat']], ['"bat šta"', []],
    ['"sta je" qualia', ['bat']], ['"sta je" missing', []], ['"qual"', []], ['„well known“', ['bat']],
    ['"known said"', ['bat']], ["o'neil", ['bat']], ['"to djuric"', ['bat']], ['"思故"', ['cat']], ['"—"', []], ['""', []], ['-', []], ['', ['bat', 'cat']],
  ])('%s', (query, found) => {
    expect(matching(rows, query, '').map(({ id }) => id)).toEqual(found)
  })
})
