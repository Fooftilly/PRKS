import { describe, expect, it } from 'vitest'
import { bundledCatalogs } from '../../i18n/catalog'
import { createI18nRuntime } from '../../i18n/runtime'
import vectors from '../../../../tests/fixtures/page_label_vectors.json'
import {
  duplicateLabels,
  labelOnePage,
  numberFrom,
  pageLabels,
  pageReference,
  rangeSummaries,
  rangesOf,
  rowErrors,
  rowsOf,
  sameRanges,
  shownLabels,
  type PageLabelRange,
  type RangeRow,
} from './model'

const range = (page_index: number, style: PageLabelRange['style'], prefix = '', first_number = 1): PageLabelRange =>
  ({ page_index, style, prefix, first_number })

const row = (key: number, page: string, style: RangeRow['style'] = 'decimal', prefix = '', first = '1'): RangeRow =>
  ({ key, page, style, prefix, first })

describe('page labels', () => {
  it.each(vectors.vectors.map((vector) => [vector.name, vector] as const))('%s', (_name, vector) => {
    expect(pageLabels(vector.ranges as PageLabelRange[], vector.page_count)).toEqual(vector.labels)
  })

  it('does not depend on the order of the ranges', () => {
    const ranges = [range(4, 'decimal'), range(0, 'roman_lower')]
    expect(pageLabels(ranges, 6)).toEqual(['i', 'ii', 'iii', 'iv', '1', '2'])
  })

  it('shows nothing when no page has a label', () => {
    expect(shownLabels([], 4)).toBeNull()
    expect(shownLabels([range(0, 'none', ' ')], 4)).toBeNull()
    expect(shownLabels([range(0, 'decimal')], null)).toBeNull()
    expect(shownLabels([range(2, 'decimal')], 3)).toEqual(['', '', '1'])
  })
})

describe('editor rows', () => {
  it('round-trips ranges through rows', () => {
    const ranges = [range(0, 'roman_lower'), range(4, 'decimal', 'A-', 3), range(6, 'none', 'Plate')]
    expect(rangesOf(rowsOf(ranges))).toEqual(ranges)
  })

  it('accepts valid rows', () => {
    expect(rowErrors([row(1, '1', 'roman_lower'), row(2, '5')], 9).size).toBe(0)
  })

  it('refuses a page outside the file', () => {
    const errors = rowErrors([row(1, '0'), row(2, '10'), row(3, 'x'), row(4, '')], 9)
    expect([...errors.keys()]).toEqual([1, 2, 3, 4])
    expect(errors.get(1)?.page).toBe('Enter a PDF page from 1 to 9.')
  })

  it('refuses a second range on the same page', () => {
    const errors = rowErrors([row(1, '3'), row(2, '3')], 9)
    expect(errors.get(2)?.page).toBe('Another range starts on PDF page 3.')
    expect(errors.has(1)).toBe(false)
  })

  it('refuses a start number out of range, except for text only', () => {
    expect(rowErrors([row(1, '1', 'decimal', '', '0')], 9).has(1)).toBe(true)
    expect(rowErrors([row(1, '1', 'decimal', '', '100001')], 9).has(1)).toBe(true)
    expect(rowErrors([row(1, '1', 'none', 'Cover', '')], 9).size).toBe(0)
  })

  it('names the page and start bounds in the digits the fields accept', () => {
    const original = window.prksI18n
    window.prksI18n = createI18nRuntime({
      catalogs: { en: bundledCatalogs().en! },
      locales: [{ code: 'en', nativeName: 'English', dir: 'ltr' }],
      storage: null,
      languages: () => ['ar-EG'],
    })
    try {
      expect(rowErrors([row(1, '13')], 12).get(1)?.page).toBe('Enter a PDF page from 1 to 12.')
      expect(rowErrors([row(1, '1', 'decimal', '', '0')], 12).get(1)?.first).toContain('100000')
    } finally {
      window.prksI18n = original
    }
  })

  it('refuses a long prefix', () => {
    expect(rowErrors([row(1, '1', 'decimal', 'x'.repeat(65))], 9).has(1)).toBe(true)
    expect(rowErrors([row(1, '1', 'decimal', 'x'.repeat(64))], 9).size).toBe(0)
  })

  it('compares mappings without their order', () => {
    expect(sameRanges([range(4, 'decimal'), range(0, 'roman_lower')], [range(0, 'roman_lower'), range(4, 'decimal')])).toBe(true)
    expect(sameRanges([range(0, 'decimal')], [range(0, 'decimal', '', 2)])).toBe(false)
    expect(sameRanges([], [range(0, 'decimal')])).toBe(false)
  })
})

describe('quick actions', () => {
  it('numbers from a page and keeps earlier ranges', () => {
    const next = numberFrom([range(0, 'roman_lower')], 4)
    expect(pageLabels(next, 7)).toEqual(['i', 'ii', 'iii', 'iv', '1', '2', '3'])
  })

  it('replaces a range that starts on the page', () => {
    expect(numberFrom([range(2, 'alpha_upper', 'x', 9)], 2)).toEqual([range(2, 'decimal')])
  })

  it('labels one page and resumes the numbering after it', () => {
    const next = labelOnePage([range(0, 'decimal')], 3, '3a', 6)
    expect(pageLabels(next, 6)).toEqual(['1', '2', '3', '3a', '4', '5'])
  })

  it('labels one page before a range that starts on the next page', () => {
    const next = labelOnePage([range(0, 'roman_lower'), range(3, 'decimal')], 2, 'Plate', 5)
    expect(pageLabels(next, 5)).toEqual(['i', 'ii', 'Plate', '1', '2'])
  })

  it('labels the last page and a page with no numbering before it', () => {
    expect(pageLabels(labelOnePage([range(0, 'decimal')], 2, 'End', 3), 3)).toEqual(['1', '2', 'End'])
  })

  it('labels one page of a PDF without labels and leaves the pages after it without one', () => {
    expect(pageLabels(labelOnePage([], 1, 'Plate', 6), 6)).toEqual(['', 'Plate', '', '', '', ''])
    expect(labelOnePage([], 3, 'End', 4)).toEqual([range(3, 'none', 'End')])
  })

  it('labels one page before the first range and leaves the pages between them without a label', () => {
    expect(pageLabels(labelOnePage([range(4, 'decimal')], 1, 'Plate', 6), 6)).toEqual(['', 'Plate', '', '', '1', '2'])
    expect(pageLabels(labelOnePage([range(2, 'decimal')], 1, 'Plate', 4), 4)).toEqual(['', 'Plate', '1', '2'])
  })
})

describe('preview', () => {
  it('summarizes each range and the pages before the first', () => {
    const ranges = [range(2, 'roman_lower'), range(4, 'decimal'), range(9, 'decimal')]
    expect(rangeSummaries(ranges, 7)).toEqual([
      { from: 1, to: 2, first: '', last: '' },
      { from: 3, to: 4, first: 'i', last: 'ii' },
      { from: 5, to: 7, first: '1', last: '3' },
    ])
    expect(rangeSummaries([], 3)).toEqual([{ from: 1, to: 3, first: '', last: '' }])
  })

  it('lists duplicate labels with their pages', () => {
    expect(duplicateLabels(['1', '2', '', '1', '2', 'x', ''])).toEqual([
      { label: '1', pages: [1, 4] },
      { label: '2', pages: [2, 5] },
    ])
  })

  it('names a page by label and PDF position', () => {
    const labels = ['i', '', '1']
    expect(pageReference(labels, 1)).toBe('Page i (PDF 1)')
    expect(pageReference(labels, 2)).toBe('PDF page 2')
    expect(pageReference(null, 2)).toBe('Page 2')
  })
})
