import { describe, expect, it, vi } from 'vitest'
import { acceptRecentRows, buildRecentProjection, recentOpenedContext } from './projection'

describe('Recent projection', () => {
  it('keeps coordinator order and drops non-rows', () => {
    const rows = acceptRecentRows([
      { id: 'b', last_opened_at: '2020-01-02T00:00:00.000Z' },
      null,
      'nope',
      { id: 'a', last_opened_at: '2020-01-03T00:00:00.000Z' },
    ])
    expect(rows.map((row) => row.id)).toEqual(['b', 'a'])
  })

  it('pairs the clock with the localized time and preserves the text fallback', () => {
    expect(recentOpenedContext('')).toEqual({ subtitle: 'Last opened: Unknown' })
    expect(recentOpenedContext(null)).toEqual({ subtitle: 'Last opened: Unknown' })
    const stamped = recentOpenedContext('2020-01-02T03:04:05.000Z')
    expect(stamped.timestamp?.icon).toBe('clock')
    expect(stamped.timestamp?.text).toBeTruthy()
    expect(stamped.subtitle).toBe(`Last opened: ${stamped.timestamp?.text}`)
  })

  it('reads the zoneless server time as UTC in a non-UTC zone', () => {
    vi.stubEnv('TZ', 'Pacific/Kiritimati')
    try {
      expect(recentOpenedContext('2026-10-15 08:48:10.615').subtitle).toBe(
        `Last opened: ${new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(Date.UTC(2026, 9, 15, 8, 48, 10, 615))}`,
      )
      expect(recentOpenedContext('2026-10-15 08:48:10.615').subtitle).not.toBe(
        `Last opened: ${new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date('2026-10-15T08:48:10.615'))}`,
      )
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('records offline provenance without sorting', () => {
    const projection = buildRecentProjection({
      rows: [{ id: '2' }, { id: '1' }],
      offlineCached: true,
      generation: 4,
    })
    expect(projection.rows.map((row) => row.id)).toEqual(['2', '1'])
    expect(projection.offlineCached).toBe(true)
    expect(projection.generation).toBe(4)
  })
})
