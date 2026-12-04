import { describe, expect, it } from 'vitest'
import { parseServerInstant } from './server-time'

describe('parseServerInstant', () => {
  it('reads the zoneless server form as UTC', () => {
    expect(parseServerInstant('2026-10-15 08:48:10.615')?.getTime()).toBe(Date.UTC(2026, 9, 15, 8, 48, 10, 615))
    expect(parseServerInstant('2026-10-15 23:59:59')?.getTime()).toBe(Date.UTC(2026, 9, 15, 23, 59, 59))
    expect(parseServerInstant('2026-10-15T00:00')?.getTime()).toBe(Date.UTC(2026, 9, 15, 0, 0))
  })

  it('keeps an explicit zone', () => {
    expect(parseServerInstant('2026-10-15T08:48:10.615Z')?.getTime()).toBe(Date.UTC(2026, 9, 15, 8, 48, 10, 615))
    expect(parseServerInstant('2026-10-15T10:48:10+02:00')?.getTime()).toBe(Date.UTC(2026, 9, 15, 8, 48, 10))
    expect(parseServerInstant(Date.UTC(2026, 0, 1))?.getTime()).toBe(Date.UTC(2026, 0, 1))
  })

  it('answers null for no value or an invalid one', () => {
    for (const value of [null, undefined, '', 'not a date', '2026-13-45 99:99:99', '2026-02-30 10:00:00', '2026-10-15 24:00:00']) {
      expect(parseServerInstant(value)).toBeNull()
    }
  })
})
