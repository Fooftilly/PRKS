import '../../../../frontend/js/research-links.js'
import { describe, expect, it } from 'vitest'
import {
  argumentIndexHash,
  argumentMatch,
  argumentKindUi,
  defaultArgumentVerdict,
  filterArgumentIndexItems,
  matchArgumentIndexItem,
  normalizeArgumentKindFilter,
} from './match'
import type { ArgumentIndexItem } from './types'

function item(partial: Partial<ArgumentIndexItem> & { id: string }): ArgumentIndexItem {
  return {
    name: partial.id,
    kind: 'argument',
    main_text: '',
    response_count: 0,
    targets: [],
    sources: [],
    ...partial,
  }
}

describe('Argument index match', () => {
  const rows = [
    item({
      id: 'A1',
      name: 'Alienation',
      kind: 'stance',
      main_text: 'Labor becomes a commodity',
      targets: [{ id: 'P1', name: 'Historical materialism', type: 'position', verdict_label: '' }],
      sources: [{ work_id: 'W1', work_title: 'Economic Manuscripts', pages: '' }],
    }),
    item({ id: 'A2', name: 'Unrelated Argument', main_text: 'Something else' }),
  ]

  it('finds a source file with the words in another order', () => {
    expect(filterArgumentIndexItems(rows, 'manuscripts, economic')).toEqual([rows[0]])
  })

  it('matches the body with significant U+FEFF and shows the same phrase', () => {
    const argument = item({ id: 'A1', main_text: 'word '.repeat(70) + 'a\uFEFFb' })
    expect(filterArgumentIndexItems([argument], 'a\uFEFFb')).toEqual([argument])
    expect(filterArgumentIndexItems([argument], 'a b')).toEqual([])
    expect(filterArgumentIndexItems([argument], '\uFEFFA1')).toEqual([])
    expect(argumentMatch(argument, 'a\uFEFFb')).toContain('a\uFEFFb')
  })

  it('matches name and main text and keeps kind, target, and source matches', () => {
    expect(argumentMatch(rows[0], 'alien')).toBe('')
    expect(argumentMatch(rows[0], 'stance')).toBe('')
    expect(argumentMatch(rows[0], 'materialism')).toBe('Target · Historical materialism')
    expect(argumentMatch(rows[0], 'manuscripts')).toBe('Source · Economic Manuscripts')
    expect(argumentMatch(rows[0], 'commodity')).toBe('Labor becomes a commodity')
    expect(matchArgumentIndexItem(rows[0], 'alien')).toBe(true)
    expect(matchArgumentIndexItem(rows[0], 'commodity')).toBe(true)
    expect(matchArgumentIndexItem(rows[0], 'stance')).toBe(true)
    expect(matchArgumentIndexItem(rows[0], 'materialism')).toBe(true)
    expect(matchArgumentIndexItem(rows[0], 'manuscripts')).toBe(true)
    expect(matchArgumentIndexItem(rows[1], 'commodity')).toBe(false)
    expect(filterArgumentIndexItems(rows, '  ')).toHaveLength(2)
  })

  it('builds kind-aware empty copy and canonical hashes', () => {
    expect(normalizeArgumentKindFilter('nope')).toBe('all')
    expect(argumentKindUi('argument').empty).toBe('No Arguments yet.')
    expect(argumentKindUi('stance').empty).toBe('No Stances yet.')
    expect(argumentKindUi('all').empty).toBe('No Arguments or Stances yet.')
    expect(argumentKindUi('stance').plural).toBe('Stances')
    expect(argumentIndexHash('all')).toBe('#/arguments')
    expect(argumentIndexHash('stance')).toBe('#/arguments?kind=stance')
    expect(defaultArgumentVerdict('stance')).toBe('holds')
    expect(defaultArgumentVerdict('argument')).toBe('supports')
  })
})
