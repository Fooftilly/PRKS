import { t } from '../../i18n'

/** A date as text holds it. `year` counts as a calendar does: 0 is 1 BC, -398 is 399 BC. */
export interface YearOf {
  readonly year: number
  /** Month and day, when the text has both and the calendar has that day. */
  readonly day: readonly [month: number, day: number] | null
  /** The text says that the year is not certain: "c. 1844", "1844?". */
  readonly uncertain: boolean
}

const AROUND = /^(?:circa|around|about|approx\.?|ca?\.|~)\s*(?=[-\d])/i
const FULL = /^(-?\d{1,5})-(\d{1,2})-(\d{1,2})$/
/** A year or the first year of a range, with an era after it. */
const YEAR = /^(-?\d{1,5})(?:\s*[-–—/]\s*\d{1,4})?(?:\s*(BCE|BC|CE|AD))?$/i

/** A text field can hold a day that no calendar has, as 1950-02-31. */
function calendarDay(year: number, month: number, day: number): readonly [number, number] | null {
  // Before 1583 the Julian calendar had a leap day in each fourth year.
  const leap = year % 4 === 0 && (year < 1583 || year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
  return days && day >= 1 && day <= days ? [month, day] : null
}

/** Null for no text, and for a text that names no single year, as "19th century". */
export function readYear(value: string): YearOf | null {
  let text = value.trim()
  const around = AROUND.test(text)
  const asked = /\?$/.test(text)
  text = text.replace(AROUND, '').replace(/\s*\?$/, '')
  const full = FULL.exec(text)
  const match = full ?? YEAR.exec(text)
  if (!match) return null
  let named = Number(match[1])
  if (!full && /^bce?$/i.test(match[2] ?? '')) named = -Math.abs(named)
  if (!named) return null
  const year = named < 0 ? named + 1 : named
  return {
    year,
    day: full ? calendarDay(year, Number(full[2]), Number(full[3])) : null,
    uncertain: around || asked,
  }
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
