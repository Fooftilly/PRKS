/**
 * Locale-aware formatting over the browser's Intl APIs. Every user-visible
 * date, time, number and list goes through these helpers so that it follows
 * the active formatting locale instead of the browser default.
 */

export type DateStyle = 'short' | 'medium' | 'long'
export type TimeStyle = 'short' | 'medium'

export interface Formatters {
  readonly locale: string
  date(value: unknown, dateStyle?: DateStyle): string
  /** A day with no time or zone. `year` is astronomical: 0 is 1 BC. */
  calendarDate(year: number, month: number, day: number): string
  dateTime(value: unknown, options?: { date?: DateStyle; time?: TimeStyle }): string
  time(value: unknown, options?: { seconds?: boolean }): string
  number(value: number, options?: Intl.NumberFormatOptions): string
  relativeTime(value: unknown, now?: number): string
  /** The calendar day: today, yesterday, a number of days ago, or the date after a week. */
  relativeDay(value: unknown, now?: number): string
  list(items: readonly string[], type?: 'conjunction' | 'disjunction' | 'unit'): string
  languageName(code: string): string
  /** The name of a writing system, from its ISO 15924 code: "Cyrl" gives "Cyrillic". */
  scriptName(code: string): string
}

/** A Date for a Date, epoch milliseconds or an ISO string; null when it does not name a real instant. */
export function toInstant(value: unknown): Date | null {
  let date: Date
  if (value instanceof Date) date = new Date(value.getTime())
  else if (typeof value === 'number') date = new Date(value)
  else if (typeof value === 'string' && value.trim()) date = new Date(value.trim())
  else return null
  return Number.isNaN(date.getTime()) ? null : date
}

const RELATIVE_UNITS: ReadonlyArray<[Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['week', 7 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60],
  ['second', 1],
]

export function createFormatters(locale: string): Formatters {
  const cache = new Map<string, unknown>()
  function cached<T>(key: string, make: () => T): T {
    let value = cache.get(key) as T | undefined
    if (value === undefined) {
      value = make()
      cache.set(key, value)
    }
    return value
  }
  // Not cached: a formatter keeps the time zone it was built in, and the device zone can change.
  const dateTimeFormat = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, options)

  return {
    locale,
    date(value, dateStyle = 'medium') {
      const date = toInstant(value)
      return date ? dateTimeFormat({ dateStyle }).format(date) : ''
    },
    calendarDate(year, month, day) {
      const date = new Date(0)
      date.setUTCFullYear(year, month - 1, day)
      // `dateStyle` does not combine with an era.
      const style: Intl.DateTimeFormatOptions =
        year > 0 ? { dateStyle: 'medium' } : { year: 'numeric', month: 'short', day: 'numeric', era: 'short' }
      return dateTimeFormat({ ...style, timeZone: 'UTC' }).format(date)
    },
    dateTime(value, options = {}) {
      const date = toInstant(value)
      return date ? dateTimeFormat({ dateStyle: options.date ?? 'medium', timeStyle: options.time ?? 'short' }).format(date) : ''
    },
    time(value, options = {}) {
      const date = toInstant(value)
      return date ? dateTimeFormat({ timeStyle: options.seconds ? 'medium' : 'short' }).format(date) : ''
    },
    number(value, options = {}) {
      return cached(`n:${JSON.stringify(options)}`, () => new Intl.NumberFormat(locale, options)).format(value)
    },
    relativeTime(value, now = Date.now()) {
      const date = toInstant(value)
      if (!date) return ''
      const seconds = Math.round((date.getTime() - now) / 1000)
      const format = cached('rt', () => new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }))
      for (const [unit, size] of RELATIVE_UNITS) {
        if (Math.abs(seconds) >= size || unit === 'second') return format.format(Math.round(seconds / size), unit)
      }
      return ''
    },
    relativeDay(value, now = Date.now()) {
      const date = toInstant(value)
      if (!date) return ''
      const dayOf = (at: Date) => Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()) / (24 * 3600 * 1000)
      const days = dayOf(date) - dayOf(new Date(now))
      if (Math.abs(days) > 6) return dateTimeFormat({ dateStyle: 'medium' }).format(date)
      return cached('rt', () => new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })).format(days, 'day')
    },
    list(items, type = 'conjunction') {
      return cached(`l:${type}`, () => new Intl.ListFormat(locale, { type })).format(items)
    },
    languageName(code) {
      try {
        return cached('dn', () => new Intl.DisplayNames([locale], { type: 'language' })).of(code) ?? code
      } catch {
        return code
      }
    },
    scriptName(code) {
      return cached('sn', () => new Intl.DisplayNames([locale], { type: 'script' })).of(code) ?? code
    },
  }
}
