import { describe, expect, it } from 'vitest'
import '../../../../frontend/js/date-format.js'
import { workCardEmptyThumbTitle } from '../../components/work-card'
import { paperCopyLine, paperSearchHref } from './paper-copy'
import { projectWorkPanelRead, workPanelBibFields } from './panel-read'

const BOOK = { id: 'W-1', title: 'Atlas', copy_kind: 'paper', copy_place: 'Home, shelf 3', borrowed_until: '2027-01-12' }

describe('a file on paper', () => {
  it('says where it is instead of that a file is missing', () => {
    expect(paperCopyLine(BOOK)).toBe('On paper · Home, shelf 3 · borrowed until 12/01/2027')
    expect(paperCopyLine({ ...BOOK, copy_place: '', borrowed_until: '' })).toBe('On paper')
    expect(paperCopyLine({ ...BOOK, copy_kind: '' })).toBe('')
    expect(workCardEmptyThumbTitle(BOOK)).toBe('On paper')
    expect(workCardEmptyThumbTitle({ ...BOOK, copy_kind: '' })).toBe('No file')
  })

  it('lists the place and the date in Details, and finds the other files there', () => {
    const { display } = projectWorkPanelRead({ ownerTabId: 't', ownerGeneration: 1, workId: 'W-1', work: BOOK })
    expect(workPanelBibFields(display).map(({ field, value }) => [field, value])).toEqual([
      ['copy_kind', 'Home, shelf 3'], ['borrowed_until', '12/01/2027'],
    ])
    expect(display.hasBibliographicText).toBe(true)
    expect(paperSearchHref('Home, shelf 3')).toBe('#/search?copy_kind=paper&copy_place=Home%2C+shelf+3')
  })
})
