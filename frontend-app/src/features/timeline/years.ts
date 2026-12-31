import { t } from '../../i18n'

/** A date as text holds it. `year` counts as a calendar does: 0 is 1 BC, -398 is 399 BC. */
export interface YearOf {
  readonly year: number
  /** Month and day, when the text has both. */
  readonly day: readonly [month: number, day: number] | null
  /** The text says that the year is not certain: "c. 1844", "1844?". */
  readonly uncertain: boolean
}

const AROUND = /^(?:circa|around|about|approx\.?|ca?\.|~)\s*(?=[-\d])/i
const FULL = /^(-?\d{1,5})-(\d{1,2})-(\d{1,2})$/
/** A year or the first year of a range, with an era after it. */
const YEAR = /^(-?\d{1,5})(?:\s*[-–—/]\s*\d{1,4})?(?:\s*(BCE|BC|CE|AD))?$/i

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
  return {
    year: named < 0 ? named + 1 : named,
    day: full ? [Number(full[2]), Number(full[3])] : null,
    uncertain: around || asked,
  }
}

export function yearText(year: number): string {
  return year > 0 ? String(year) : t('people.date.bc', { year: String(1 - year) })
}

export function dateYearText(date: YearOf): string {
  return date.uncertain ? t('timeline.around', { year: yearText(date.year) }) : yearText(date.year)
}

/** Full years between two dates, and whether both days are known, so that the number is exact. */
export function yearsBetween(from: YearOf, to: YearOf): { years: number; exact: boolean } {
  const years = to.year - from.year
  if (!from.day || !to.day || from.uncertain || to.uncertain) return { years, exact: false }
  const early = to.day[0] < from.day[0] || (to.day[0] === from.day[0] && to.day[1] < from.day[1])
  return { years: early ? years - 1 : years, exact: true }
}

const STEPS = [1, 2, 5]

/** The smallest usual step (1, 2, 5, 10, 20, …) that has at least `least` years. */
export function yearStep(least: number): number {
  for (let power = 1; ; power *= 10) {
    for (const step of STEPS) if (step * power >= least) return step * power
  }
}
