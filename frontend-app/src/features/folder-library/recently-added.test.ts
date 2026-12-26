import '../../../../frontend/js/research-links.js'
import { describe, expect, it, vi } from 'vitest'
import { recentlyAddedDateLabel, recentlyAddedMatchesQuery } from './recently-added'
import type { FolderRow, RecentlyAddedWork } from './types'

const folders: FolderRow[] = [
  { id: 'f1', title: 'Critical Theory', parent_id: null, work_count: 1, child_count: 0 },
]

describe('recently added helpers', () => {
  it('matches bibliographic fields, status, type, and folder title', () => {
    const work: RecentlyAddedWork = {
      id: 'w1',
      title: 'Minima Moralia',
      linked_authors: 'Adorno',
      year: 1951,
      publisher: 'Suhrkamp',
      doc_type: 'book',
      folder_id: 'f1',
    }
    expect(recentlyAddedMatchesQuery(work, '', folders)).toBe(true)
    expect(recentlyAddedMatchesQuery(work, 'adorno', folders)).toBe(true)
    expect(recentlyAddedMatchesQuery(work, '1951', folders)).toBe(true)
    expect(recentlyAddedMatchesQuery(work, 'suhrkamp', folders)).toBe(true)
    expect(recentlyAddedMatchesQuery(work, 'critical', folders)).toBe(true)
    expect(recentlyAddedMatchesQuery(work, 'benjamin', folders)).toBe(false)
    expect(recentlyAddedMatchesQuery({ ...work, folder_id: 'gone' }, 'critical', folders)).toBe(false)
  })

  it('matches displayed credits, published years, status and translated type labels', () => {
    vi.stubGlobal('prksDocTypeMeta', () => ({ label: 'PhD thesis' }))
    try {
      const work = { id: 'w2', primary_editor: 'Singh', published_date: '2019-01-01', status: 'Planned', doc_type: 'phdthesis' }
      for (const query of ['Singh', '2019', '2019-01', 'planned', 'PhD thesis', 'phdthesis']) {
        expect(recentlyAddedMatchesQuery(work, query, folders)).toBe(true)
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('finds accented names typed without accents, as Search does', () => {
    const work = { id: 'w3', title: 'Šta je svest? Čulno iskustvo', linked_authors: 'Đorđe Živković' }
    for (const query of ['culno', 'Čulno', 'sta je svest', 'zivkovic', 'dorde']) {
      expect(recentlyAddedMatchesQuery(work, query, folders), query).toBe(true)
    }
  })

  it('formats a concise date and omits invalid ones', () => {
    expect(recentlyAddedDateLabel('')).toBe('')
    expect(recentlyAddedDateLabel('not a date')).toBe('')
    expect(recentlyAddedDateLabel('2026-09-05T10:00:00Z')).toMatch(/2026/)
  })

  it('dates a zoneless server time by its UTC instant in a non-UTC zone', () => {
    vi.stubEnv('TZ', 'Pacific/Kiritimati')
    try {
      const options = { month: 'short', day: 'numeric', year: 'numeric' } as const
      expect(recentlyAddedDateLabel('2026-09-05 23:30:00')).toBe(
        new Date(Date.UTC(2026, 8, 5, 23, 30)).toLocaleDateString(undefined, options),
      )
      expect(recentlyAddedDateLabel('2026-09-05 23:30:00')).toMatch(/Sep 6, 2026/)
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
