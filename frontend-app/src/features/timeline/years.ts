import { isoDay, isoYear, readDate, type Calendar } from '../../domain/dates'
import { formatters, t } from '../../i18n'

/** A date as text holds it. `year` counts as a calendar does: 0 is 1 BC, -398 is 399 BC. */
export interface YearOf {
  readonly year: number
  /** Month and day, when the text has both and the calendar has that day. */
  readonly day: readonly [month: number, day: number] | null
  /** The first and the last possible day, counted alike for both calendars. Null for a day that the shared reader refuses. */
  readonly span: { readonly first: number; readonly last: number; readonly calendar: Calendar } | null
  /** The text says that the year is not certain: "c. 1844", "1844?". */
  readonly uncertain: boolean
}

/** The first date of a value, as the shared reader writes it. */
const FIRST = /^\[?(-?\d{4})(?:-(\d{2})(?:-(\d{2}))?)?[?~%]?(?:$|\/|\.\.)/
/** The year of the last date of a value. */
const LAST = /(?:^|\/|\.\.)(-?\d{4})[^/.]*$/
/** A day that the shared reader refuses: one that no calendar has, or one of a year with less than four digits. */
const FULL = /^(-?\d{1,4})-(\d{1,2})-(\d{1,2})$/

/** A text field can hold a day that no calendar has, as 1950-02-31. */
function calendarDay(year: number, month: number, day: number): readonly [number, number] | null {
  // Before 1583 the Julian calendar had a leap day in each fourth year.
  const leap = year % 4 === 0 && (year < 1583 || year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
  return days && day >= 1 && day <= days ? [month, day] : null
}

/** Null for no text, and for a text that names no single year, as "19th century". Of a range it is the first year. */
export function readYear(value: string): YearOf | null {
  const date = readDate(value)
  if (date) {
    const first = FIRST.exec(date.edtf)
    if (!first || date.first === null || date.last === null || (date.kind === 'between' && LAST.exec(date.edtf)?.[1] !== first[1])) return null
    const day = date.kind === 'date' && first[3] ? [Number(first[2]), Number(first[3])] as const : null
    return { year: Number(first[1]), day, span: { first: date.first, last: date.last, calendar: date.calendar }, uncertain: date.approximate || date.uncertain }
  }
  const full = FULL.exec(value.trim())
  const named = Number(full?.[1])
  if (!full || !named) return null
  const year = isoYear(Math.abs(named), named < 0)
  return { year, day: calendarDay(year, Number(full[2]), Number(full[3])), span: null, uncertain: false }
}

export function yearText(year: number): string {
  const digits = (value: number): string => formatters().number(value, { useGrouping: false })
  return year > 0 ? digits(year) : t('people.date.bc', { year: digits(1 - year) })
}

export function dateYearText(date: YearOf): string {
  return date.uncertain ? t('timeline.around', { year: yearText(date.year) }) : yearText(date.year)
}

const earlierInYear = (a: readonly [number, number], b: readonly [number, number]): boolean => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])

/** Whether each possible day of `date` is after `than`. */
export function isAfter(date: YearOf, than: YearOf): boolean {
  if (date.uncertain || than.uncertain) return false
  if (date.span && than.span) return date.span.first > than.span.last
  if (date.year !== than.year) return date.year > than.year
  return !!date.day && !!than.day && earlierInYear(than.day, date.day)
}

function inGregorian(date: YearOf, first: number): YearOf {
  const [, year, month, day] = /^(-?\d+)-(\d+)-(\d+)$/.exec(isoDay(first))!
  return { ...date, year: Number(year), day: [Number(month), Number(day)], span: null }
}

/** Full years between two dates, and whether both days are known, so that the number is exact. */
export function yearsBetween(from: YearOf, to: YearOf): { years: number; exact: boolean } {
  if (from.day && to.day && from.span && to.span && from.span.calendar !== to.span.calendar) {
    return yearsBetween(inGregorian(from, from.span.first), inGregorian(to, to.span.first))
  }
  const years = to.year - from.year
  if (!from.day || !to.day || from.uncertain || to.uncertain) return { years, exact: false }
  return { years: earlierInYear(to.day, from.day) ? years - 1 : years, exact: true }
}

const STEPS = [1, 2, 5]

/** The smallest usual step (1, 2, 5, 10, 20, …) that has at least `least` years. */
export function yearStep(least: number): number {
  for (let power = 1; ; power *= 10) {
    for (const step of STEPS) if (step * power >= least) return step * power
  }
}
