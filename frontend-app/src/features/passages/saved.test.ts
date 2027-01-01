import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { savedPassageNotice } from './saved'

const passage = { id: 'PS-1', work_id: 'W-1', quote: 'Why is there experience?', page_index_start: 3, page_index_end: 3, page_label_start: '', page_label_end: '' }
const pane = {
  getResource: (name: string) => name === 'workRouteProjection'
    ? { effectiveWork: { author_text: 'David Chalmers', published_date: '1995' } } : null,
}

function labels(notice: PassageNotice | null): string[] | undefined {
  return notice?.actions.map(({ label }) => label)
}

afterEach(() => {
  delete window.prksInsertNoteParagraphs
  delete window.prksOpenResearchPicker
  delete window.fetchArguments
  delete window.addArgumentSource
  delete window.createArgument
  delete window.prksAlertDialog
})

describe('the notice at a saved Passage', () => {
  it('puts the quote with its place into the note of the pane, once', async () => {
    window.prksInsertNoteParagraphs = vi.fn(() => 'caret' as const)
    const saved = savedPassageNotice(pane, passage)
    expect(saved.message).toBe('Passage saved')
    expect(labels(saved)).toEqual(['Insert in notes', 'Use in an argument'])
    const next = await saved.actions[0]!.run()
    expect(window.prksInsertNoteParagraphs).toHaveBeenCalledWith(pane,
      '> Why is there experience?\n>\n> ([[passage:PS-1|Chalmers 1995, p. 4]])')
    expect(next?.message).toBe('Passage added to your notes')
    expect(labels(next)).toEqual(['Use in an argument'])
  })

  it('says when the quote went to the end of the note', async () => {
    window.prksInsertNoteParagraphs = () => 'end'
    expect((await savedPassageNotice(pane, passage).actions[0]!.run())?.message).toBe('Passage added at the end of your notes')
  })

  it('offers the insert again while the note is not ready', async () => {
    window.prksInsertNoteParagraphs = () => ''
    const next = await savedPassageNotice(pane, passage).actions[0]!.run()
    expect(next?.message).toBe('Your notes are not open yet. Try again in a moment.')
    expect(labels(next)).toEqual(['Insert in notes', 'Use in an argument'])
  })

  describe('Use in an argument', () => {
    type Picker = Parameters<NonNullable<typeof window.prksOpenResearchPicker>>[0]
    let picker: Picker | undefined
    const source = { work_id: 'W-1', passage_id: 'PS-1', pages: '4' }
    beforeEach(() => {
      picker = undefined
      window.prksOpenResearchPicker = (options) => { picker = options }
      window.fetchArguments = async () => [{ id: 'AR-1', name: 'Zombies', kind: 'argument' }]
    })
    const use = async (owner: Parameters<typeof savedPassageNotice>[0] = pane) => {
      const answer = savedPassageNotice(owner, passage).actions[1]!.run()
      await vi.waitFor(() => expect(picker).toBeDefined())
      return { answer }
    }

    it('gives the chosen Argument the Passage and its page, and leaves the insert', async () => {
      window.addArgumentSource = vi.fn(async () => true)
      const { answer } = await use()
      expect(picker?.context).toBe(passage.quote)
      picker?.onPick('AR-1')
      const next = await answer
      expect(window.addArgumentSource).toHaveBeenCalledWith('AR-1', source)
      expect(next?.message).toBe('Passage is now a source of “Zombies”')
      expect(labels(next)).toEqual(['Insert in notes'])
    })

    it('says when the Argument already has the Passage', async () => {
      window.addArgumentSource = async () => false
      const { answer } = await use()
      picker?.onPick('AR-1')
      expect((await answer)?.message).toBe('“Zombies” already has this passage as a source')
    })

    it('creates a Stance with the typed name and the Passage as its source', async () => {
      window.createArgument = vi.fn(async () => ({ id: 'AR-2' }))
      const { answer } = await use()
      expect(picker?.createItems?.('Dualism').map(({ kind }) => kind)).toEqual(['argument', 'stance'])
      picker?.onCreate?.('Dualism', 'stance')
      expect((await answer)?.message).toBe('Passage is now a source of “Dualism”')
      expect(window.createArgument).toHaveBeenCalledWith({ name: 'Dualism', kind: 'stance', sources: [source] })
    })

    it('shows why nothing was saved and keeps both actions', async () => {
      window.prksAlertDialog = vi.fn(async () => {})
      window.addArgumentSource = async () => { throw new Error('This Argument is being deleted, so it cannot be changed.') }
      const { answer } = await use()
      picker?.onPick('AR-1')
      expect(await answer).toBeNull()
      expect(window.prksAlertDialog).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'This Argument is being deleted, so it cannot be changed.' }))
    })

    it('opens no picker for a reader that is gone, and saves nothing without a choice', async () => {
      expect(await savedPassageNotice({ ...pane, generation: 1, isCurrent: () => false }, passage).actions[1]!.run()).toBeNull()
      expect(picker).toBeUndefined()
      const { answer } = await use()
      picker?.onClose?.()
      expect(await answer).toBeNull()
    })
  })
})
