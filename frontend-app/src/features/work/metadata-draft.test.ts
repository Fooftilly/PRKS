import { describe, expect, it } from 'vitest'
import {
  acceptWorkMetaField,
  cloneWorkMetaDraft,
  commitWorkMetaBaseline,
  workMetaDraftIsDirty,
  workMetaGroupFields,
  workMetaSessionStill,
  type WorkMetaDraft,
} from './metadata-draft'

function draft(patch: Partial<WorkMetaDraft> = {}): WorkMetaDraft {
  return cloneWorkMetaDraft({
    title: 'Alpha',
    status: 'Not Started',
    doc_type: 'article',
    publisher: 'Held Press',
    ...patch,
  })
}

describe('work metadata draft', () => {
  it('treats the explicit baseline as the leave-guard base, not a later overlay', () => {
    const baseline = draft({ title: 'Alpha', publisher: 'Held Press' })
    const typed = cloneWorkMetaDraft(baseline)
    typed.title = 'Only Work A Draft'
    expect(workMetaDraftIsDirty(typed, baseline)).toBe(true)
    const overlay = cloneWorkMetaDraft(baseline)
    overlay.publisher = 'Server Press'
    expect(workMetaDraftIsDirty(typed, baseline)).toBe(true)
    expect(workMetaDraftIsDirty(cloneWorkMetaDraft(baseline), baseline)).toBe(false)
  })

  it('commits the saved values and keeps a field typed past them dirty', () => {
    const baseline = draft()
    const current = cloneWorkMetaDraft(baseline)
    current.title = 'Saved title'
    current.publisher = 'Still typing'
    const snapshot = cloneWorkMetaDraft(current)
    snapshot.publisher = 'Still typing'
    current.publisher = 'Typed after save'
    commitWorkMetaBaseline(baseline, snapshot, ['title', 'publisher'])
    expect(baseline.title).toBe('Saved title')
    expect(baseline.publisher).toBe('Still typing')
    expect(workMetaDraftIsDirty(current, baseline)).toBe(true)
  })

  it('keeps a focused field when an acknowledgement arrives', () => {
    const baseline = draft()
    const current = cloneWorkMetaDraft(baseline)
    current.title = 'Typing'
    acceptWorkMetaField(current, baseline, 'title', 'Canonical', 'title')
    expect(current.title).toBe('Typing')
    acceptWorkMetaField(current, baseline, 'publisher', 'Ack Press', '')
    expect(current.publisher).toBe('Ack Press')
    expect(baseline.publisher).toBe('Ack Press')
    expect(baseline.title).toBe('Alpha')
  })

  it('keeps an unsaved edit when an acknowledgement moves its baseline', () => {
    const baseline = draft()
    baseline.year = '2000'
    const current = cloneWorkMetaDraft(baseline)
    current.year = '2001'
    acceptWorkMetaField(current, baseline, 'year', '2000', '')
    expect(current.year).toBe('2001')
    expect(baseline.year).toBe('2000')
    commitWorkMetaBaseline(baseline, { year: '2001' }, ['year'])
    expect(workMetaDraftIsDirty(current, baseline)).toBe(false)
  })

  it('replaces an unsaved edit when the user chooses the server value', () => {
    const baseline = draft()
    baseline.source_url = 'https://video/B'
    const current = cloneWorkMetaDraft(baseline)
    current.source_url = 'https://video/C'
    acceptWorkMetaField(current, baseline, 'source_url', 'https://video/D', '', true)
    expect(current.source_url).toBe('https://video/D')
    expect(workMetaDraftIsDirty(current, baseline)).toBe(false)
  })

  it('refuses a save once the panel or the session has moved on', () => {
    const open = {
      mode: 'metadata',
      session: 2,
      draftWorkId: 'A',
      entityWorkId: 'A',
      routeName: 'work',
      routeWorkId: 'A',
      panelOwnerTabId: 'main',
      tabId: 'main',
    }
    expect(workMetaSessionStill(open, 'A', 2)).toBe(true)
    expect(workMetaSessionStill({ ...open, entityWorkId: null }, 'A', 2)).toBe(true)
    expect(workMetaSessionStill({ ...open, panelOwnerTabId: 'side' }, 'A', 2)).toBe(false)
    expect(workMetaSessionStill({ ...open, session: 3 }, 'A', 2)).toBe(false)
    expect(workMetaSessionStill({ ...open, entityWorkId: 'B', routeWorkId: 'B' }, 'A', 2)).toBe(false)
    expect(workMetaSessionStill({ ...open, mode: 'view' }, 'A', 2)).toBe(false)
  })

  it('leaves the address and the page of a PDF out of the publication of a file with a player', () => {
    expect(workMetaGroupFields('bib', 'video')).toEqual(workMetaGroupFields('bib', 'pdf').filter((field) => field !== 'source_url' && field !== 'thumb_page'))
    expect(workMetaGroupFields('bib', 'pdf')).toContain('citation_style')
    expect(workMetaGroupFields('bib', 'pdf')).toContain('abstract')
    expect(workMetaGroupFields('bib', 'pdf')).toContain('source_url')
    expect(workMetaGroupFields('identity', 'pdf')).toEqual(['title', 'doc_type'])
  })
})
