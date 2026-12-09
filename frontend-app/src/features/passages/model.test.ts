import { describe, expect, it } from 'vitest'
import { assetIdOf, excerpt, pageReference, passageName, type PassageRow } from './model'

function row(extra: Partial<PassageRow> = {}): PassageRow {
  return {
    id: 'PS-1', work_id: 'W-1', asset_id: 'AS-1', source_state: 'current',
    page_index_start: 5, page_index_end: 5, page_label_start: 'iv', page_label_end: 'iv',
    quote: 'the quoted text', capture_method: 'pdf_text', title: '', revision: 0,
    ...extra,
  }
}

describe('Passage model', () => {
  it('names a page by its captured label and its PDF position', () => {
    expect(pageReference(row())).toBe('Page iv (PDF 6)')
    expect(pageReference(row({ page_label_start: '', page_label_end: '' }))).toBe('PDF page 6')
  })

  it('names a range of pages', () => {
    expect(pageReference(row({ page_index_end: 6, page_label_end: 'v' }))).toBe('Pages iv–v (PDF 6–7)')
    expect(pageReference(row({ page_index_end: 6, page_label_end: '' }))).toBe('PDF pages 6–7')
  })

  it('names a Passage by its title, else by the start of its quote', () => {
    expect(passageName(row({ title: 'On method' }))).toBe('On method')
    expect(passageName(row())).toBe('the Passage “the quoted text”')
  })

  it('cuts a long quote at a word', () => {
    expect(excerpt('one two three four', 9)).toBe('one two…')
    expect(excerpt('one  two\nthree', 40)).toBe('one two three')
    expect(excerpt('abcdefghijkl', 5)).toBe('abcde…')
  })

  it('reads the Asset from a managed PDF path only', () => {
    expect(assetIdOf('/api/assets/AS-0A1B/content?v=0123456789abcdef')).toBe('AS-0A1B')
    expect(assetIdOf('/api/assets/AS-0A1B/content')).toBe('AS-0A1B')
    expect(assetIdOf('https://example.org/a.pdf')).toBe('')
    expect(assetIdOf('')).toBe('')
  })
})
