import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createFormatters } from './format'

const instant = Date.UTC(2026, 8, 5, 14, 30, 15)

beforeAll(() => {
  vi.stubEnv('TZ', 'UTC')
})
afterAll(() => {
  vi.unstubAllEnvs()
})

describe('locale-aware formatters', () => {
  it('use the device time zone when it formats', () => {
    vi.stubEnv('TZ', 'Pacific/Kiritimati')
    try {
      expect(createFormatters('en-US').date(instant, 'short')).toBe('9/6/26')
    } finally {
      vi.stubEnv('TZ', 'UTC')
    }
  })

  it('follow the locale for dates, times and numbers', () => {
    const us = createFormatters('en-US')
    const de = createFormatters('de-DE')
    expect(us.date(instant, 'short')).toMatch(/^9\/5\/26$/)
    expect(de.date(instant, 'short')).toMatch(/^05\.09\.26$/)
    expect(us.number(1234567.5)).toBe('1,234,567.5')
    expect(de.number(1234567.5)).toBe('1.234.567,5')
    expect(us.dateTime(new Date(instant))).toContain('2026')
    expect(us.time(instant, { seconds: true })).toMatch(/\d{1,2}:\d{2}:\d{2}/)
  })

  it('format a calendar day in every time zone and era', () => {
    vi.stubEnv('TZ', 'Pacific/Kiritimati')
    try {
      const us = createFormatters('en-US')
      expect(us.calendarDate(1966, 4, 20)).toBe('Apr 20, 1966')
      expect(us.calendarDate(50, 3, 1)).toBe('Mar 1, 50')
      expect(us.calendarDate(-347, 3, 5)).toBe('Mar 5, 348 BC')
      expect(createFormatters('de-DE').calendarDate(1966, 4, 20)).toBe('20.04.1966')
    } finally {
      vi.stubEnv('TZ', 'UTC')
    }
  })

  it('accept ISO strings and refuse non-instants', () => {
    const f = createFormatters('en-US')
    expect(f.date('2026-09-05T14:30:15Z', 'medium')).toBe('Sep 5, 2026')
    for (const bad of [null, undefined, '', 'not a date', Number.NaN, {}]) {
      expect(f.date(bad)).toBe('')
      expect(f.dateTime(bad)).toBe('')
      expect(f.time(bad)).toBe('')
      expect(f.relativeTime(bad)).toBe('')
    }
  })

  it('formats relative times, lists and language names', () => {
    const f = createFormatters('en-US')
    expect(f.relativeTime(instant - 3 * 24 * 3600 * 1000, instant)).toBe('3 days ago')
    expect(f.relativeTime(instant + 90 * 1000, instant)).toBe('in 2 minutes')
    expect(f.relativeTime(instant, instant)).toBe('now')
    const noon = new Date(2026, 11, 29, 12).getTime()
    expect(f.relativeDay(new Date(2026, 11, 29, 0, 1), noon)).toBe('today')
    expect(f.relativeDay(new Date(2026, 11, 28, 23, 59), noon)).toBe('yesterday')
    expect(f.relativeDay(new Date(2026, 11, 23, 1), noon)).toBe('6 days ago')
    expect(f.relativeDay(new Date(2026, 11, 22, 23), noon)).toBe('Dec 22, 2026')
    expect(f.relativeDay('no date')).toBe('')
    expect(f.list(['A', 'B', 'C'])).toBe('A, B, and C')
    expect(f.list(['A', 'B'], 'disjunction')).toBe('A or B')
    expect(f.languageName('de')).toBe('German')
  })
})
