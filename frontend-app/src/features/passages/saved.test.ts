import { afterEach, describe, expect, it, vi } from 'vitest'
import { savedPassageNotice } from './saved'

const passage = { id: 'PS-1', quote: 'Why is there experience?', page_index_start: 3, page_index_end: 3, page_label_start: '', page_label_end: '' }
const pane = {
  getResource: (name: string) => name === 'workRouteProjection'
    ? { effectiveWork: { author_text: 'David Chalmers', published_date: '1995' } } : null,
}

afterEach(() => {
  delete window.prksInsertNoteParagraphs
})

describe('the notice at a saved Passage', () => {
  it('puts the quote with its place into the note of the pane, once', async () => {
    window.prksInsertNoteParagraphs = vi.fn(() => 'caret' as const)
    const saved = savedPassageNotice(pane, passage)
    expect(saved.message).toBe('Passage saved')
    expect(saved.actions.map(({ label }) => label)).toEqual(['Insert in notes'])
    const next = await saved.actions[0]!.run()
    expect(window.prksInsertNoteParagraphs).toHaveBeenCalledWith(pane,
      '> Why is there experience?\n>\n> ([[passage:PS-1|Chalmers 1995, p. 4]])')
    expect(next).toEqual({ message: 'Passage added to your notes', actions: [] })
  })

  it('says when the quote went to the end of the note', async () => {
    window.prksInsertNoteParagraphs = () => 'end'
    expect((await savedPassageNotice(pane, passage).actions[0]!.run())?.message).toBe('Passage added at the end of your notes')
  })

  it('offers the insert again while the note is not ready', async () => {
    window.prksInsertNoteParagraphs = () => ''
    const next = await savedPassageNotice(pane, passage).actions[0]!.run()
    expect(next?.message).toBe('Your notes are not open yet. Try again in a moment.')
    expect(next?.actions.map(({ label }) => label)).toEqual(['Insert in notes'])
  })
})
