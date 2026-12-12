import '../../../../frontend/js/research-links.js'
import { describe, expect, it } from 'vitest'
import { vectors } from '../../../../tests/fixtures/text_identity_vectors.json'
import { filterNames } from '../name-filter'
import { publisherRows, publisherSearchHash, publisherStatsLabel } from './projection'

describe('Publishers projection', () => {
  it('keeps server order and derives the row labels', () => {
    const rows = publisherRows([
      { id: 'b', name: 'Beta', work_count: 2, aliases: ['B'] },
      { id: 'a', name: 'Ada & Co', work_count: 1, aliases: [] },
    ])
    expect(rows.map((row) => row.id)).toEqual(['b', 'a'])
    expect(rows[0]).toMatchObject({ workCount: 2, aliases: ['B'], stats: '2 files · 1 alias' })
    expect(rows[1]).toMatchObject({
      stats: '1 file',
      searchHash: '#/search?publisher=Ada%20%26%20Co',
      encodedName: 'Ada%20%26%20Co',
    })
  })

  it('normalizes queries with the shared name identity vectors', () => {
    for (const { input, key, note } of vectors) {
      expect(filterNames([], input).needle, note).toBe(key)
    }
  })

  it('matches equivalent names and aliases in server order without stripping accents', () => {
    const rows = publisherRows([
      { id: 'z', name: 'Straße Verlag', work_count: 0, aliases: ['Straße'] },
      { id: 'a', name: 'Éditions du Seuil', work_count: 1, aliases: ['Die Straße', 'ΟΔΟΣ'] },
    ])
    expect(filterNames(rows, 'STRASSE').matches).toEqual([
      { row: rows[0] },
      { row: rows[1], matchedAlias: 'Die Straße' },
    ])
    expect(filterNames(rows, ' E\u0301DITIONS\u00a0 du ').matches).toEqual([{ row: rows[1] }])
    expect(filterNames(rows, 'Editions').matches).toEqual([])
    expect(filterNames(rows, 'σ').matches).toEqual([{ row: rows[1], matchedAlias: 'ΟΔΟΣ' }])
  })

  it('formats the legacy file and alias line', () => {
    expect(publisherStatsLabel(1, 0)).toBe('1 file')
    expect(publisherStatsLabel(2, 0)).toBe('2 files')
    expect(publisherStatsLabel(1, 1)).toBe('1 file · 1 alias')
    expect(publisherStatsLabel(3, 2)).toBe('3 files · 2 aliases')
    expect(publisherSearchHash('Oxford University Press')).toBe(
      '#/search?publisher=Oxford%20University%20Press',
    )
  })
})
