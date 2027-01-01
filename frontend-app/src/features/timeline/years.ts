import { isoYear, readDate } from '../../domain/dates'
import { t } from '../../i18n'

/** A date as text holds it. `year` counts as a calendar does: 0 is 1 BC, -398 is 399 BC. */
export interface YearOf {
  readonly year: number
  /** Month and day, when the text has both and the calendar has that day. */
  readonly day: readonly [month: number, day: number] | null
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
    const first = date.first !== null && date.last !== null ? FIRST.exec(date.edtf) : null
    if (!first || (date.kind === 'between' && LAST.exec(date.edtf)?.[1] !== first[1])) return null
    const day = date.kind === 'date' && first[3] ? [Number(first[2]), Number(first[3])] as const : null
    return { year: Number(first[1]), day, uncertain: date.approximate || date.uncertain }
  }
  const full = FULL.exec(value.trim())
  const named = Number(full?.[1])
  if (!full || !named) return null
  const year = isoYear(Math.abs(named), named < 0)
  return { year, day: calendarDay(year, Number(full[2]), Number(full[3])), uncertain: false }
}

export function yearText(year: number): string {
  return year > 0 ? String(year) : t('people.date.bc', { year: String(1 - year) })
}

export function dateYearText(date: YearOf): string {
  return date.uncertain ? t('timeline.around', { year: yearText(date.year) }) : yearText(date.year)
}

const earlierInYear = (a: readonly [number, number], b: readonly [number, number]): boolean => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])

/** Whether `date` is certainly after `than`: in a later year, or on a later known day of the same year. */
export function isAfter(date: YearOf, than: YearOf): boolean {
  if (date.uncertain || than.uncertain) return false
  if (date.year !== than.year) return date.year > than.year
  return !!date.day && !!than.day && earlierInYear(than.day, date.day)
}

/** Full years between two dates, and whether both days are known, so that the number is exact. */
export function yearsBetween(from: YearOf, to: YearOf): { years: number; exact: boolean } {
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
