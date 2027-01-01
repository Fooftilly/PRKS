/**
 * Reads a date such as `around 1844` or `5th century BC`.
 *
 * `backend/domain/dates/reader.py` is the same reader for the server, and
 * `tests/fixtures/dates.json` holds the cases that both must read alike.
 *
 * A day is a number: the days from 1970-01-01 in the Gregorian calendar,
 * which also counts before 1582. A year is the year of ISO 8601: 1 BC is 0,
 * and 428 BC is -427.
 */
export type Calendar = 'gregorian' | 'julian'
export type Precision = 'day' | 'month' | 'year' | 'decade' | 'century'

/** What a text means. `between` is one date in a time, `range` is the whole time. */
export interface ScholarlyDate {
  readonly edtf: string
  readonly calendar: Calendar
  readonly kind: 'date' | 'between' | 'range'
  readonly precision: Precision
  readonly approximate: boolean
  readonly uncertain: boolean
  /** The first and the last possible day; null on the side that is open. */
  readonly first: number | null
  readonly last: number | null
  readonly words: string
}

/** One written date: a day, a month, a year, or the first year of a decade or a century. */
interface Point {
  readonly precision: Precision
  readonly year: number
  readonly month: number
  readonly day: number
  readonly approximate: boolean
  readonly uncertain: boolean
}

interface Parts {
  readonly kind: ScholarlyDate['kind']
  readonly start: Point | null
  readonly end: Point | null
}

const MAX_CHARS = 100
/** 9999 BC to 9999, so that each year in words has four digits at most. */
const FIRST_YEAR = -9998
const LAST_YEAR = 9999

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December',
]
const ERA = 'bce?|ce|ad'
const NTH = 'st|nd|rd|th'
const MONTH = [...MONTHS.flatMap(name => [name.toLowerCase(), name.slice(0, 3).toLowerCase()]), 'sept'].join('|')

const DOTTED_ERA = /\b(?:(b)\. ?c\.(?: ?(e)\.)?|(a)\. ?d\.|(c)\. ?e\.)/g
const OLD_STYLE = /,? ?(?:\((?:old style|o\. ?s\.|julian(?: calendar)?)\)|old style|o\. ?s\.)$/
const ABOUT = /^(?:(?:around|about|approximately|approx\.?|circa|ca\.?|c\.?|~)(?: |(?=[0-9]))|(?:c\.|ca\.|~)(?=-?[0-9]))/
const PART = /^(early|middle|mid|late)[ -](?:(?:in|of) )?(?:the )?/
const CENTURY = new RegExp(`^(?:the )?([0-9]{1,2})(?:${NTH})[ -](?:century|cent\\.)(?: (${ERA}))?$`)
const DECADE = new RegExp(`^(?:the )?([0-9]{1,3}0)'?s(?: (${ERA}))?$`)
const DECADE_OF = /^(?:the )?decade of ([0-9]{2,3}0)$/
const YEAR = new RegExp(`^(?:(ad|ce) ?)?([0-9]{1,4})(?: ?(${ERA}))?$`)
const MONTH_YEAR = new RegExp(`^(${MONTH})\\.?,? (?:of )?(.+)$`)
const DAY_MONTH = new RegExp(`^(?:the )?([0-9]{1,2})(?:${NTH})?(?: of)? (${MONTH})\\.?,? (.+)$`)
const MONTH_DAY = new RegExp(`^(${MONTH})\\.? ([0-9]{1,2})(?:${NTH})?,? (.+)$`)
const NUMERIC = /^([0-9]{1,2})([/.-])([0-9]{1,2})\2(-[0-9]{1,4}|[0-9]{3,4})$/
const COMPACT = /^([0-9]{2})([0-9]{2})([1-9][0-9]{3})$/
const ISO = /^([0-9]{4}|-(?!0+-)[0-9]{1,4})-(?:([0-9]{2})|([0-9]{1,2})-([0-9]{1,2}))$/
const MINUS_YEAR = /^-([1-9][0-9]{0,3})$/
const SHORT_END = /^(.*?)([0-9]{3,4}) ?[-/] ?([0-9]{1,2})$/
/** What stands before the year of a month that ends a range, as in "1844-05 to 1844-07". */
const RANGE_BEFORE = /^.+(?:[-/]| to| until| till) ?$/
/** "2001–05" is years, and "2001-05" with a hyphen is May. */
const DASHED_YEARS = /(?<![0-9\u2010-\u2015-])([0-9]{4})[\u2012-\u2015]([0-9]{2})(?![0-9\u2010-\u2015-])/g
/** The form of a file stores the year 950 without the zero in front. */
const SHORT_YEAR_DAY = /^[1-9][0-9]{0,2}-[0-9]{2}-[0-9]{2}$/
const SLASH = /([0-9]{3,4})\/([0-9]{3,4})/g
const EDTF = /^(-?)(?:([0-9]{4})(?:-([0-9]{2})(?:-([0-9]{2}))?)?|([0-9]{3})X|([0-9]{2})XX)([?~%]?)$/
const SMALL = /^[0-9]{1,2}$/
const ERA_END = new RegExp(`(?:${ERA})$`)

const floor = (value: number, by: number) => Math.floor(value / by)
const rest = (value: number, by: number) => value - floor(value, by) * by

// --- Calendars ---------------------------------------------------------------

/** The only step from "428 BC" to the year -427: our era has no year 0, and ISO 8601 has one. */
export const isoYear = (count: number, beforeChrist: boolean): number => (beforeChrist ? 1 - count : count)

function monthDays(year: number, month: number, calendar: Calendar): number {
  if (month !== 2) return [4, 6, 9, 11].includes(month) ? 30 : 31
  return year % 4 === 0 && (calendar === 'julian' || year % 100 !== 0 || year % 400 === 0) ? 29 : 28
}

/** A year that starts in March has its leap day at the end. */
function dayNumber({ year, month, day }: Point, calendar: Calendar): number {
  const shifted = month < 3 ? year - 1 : year
  const days = shifted * 365 + floor(shifted, 4) + floor(153 * ((month + 9) % 12) + 2, 5) + day - 1
  return calendar === 'julian' ? days - 719470 : days - floor(shifted, 100) + floor(shifted, 400) - 719468
}

const yearDigits = (year: number) => `${year < 0 ? '-' : ''}${String(Math.abs(year)).padStart(4, '0')}`
const two = (value: number) => String(value).padStart(2, '0')

/** The day as `YYYY-MM-DD` in the Gregorian calendar, with `-` before a year below 0. */
export function isoDay(day: number): string {
  const days = day + 719468
  const era = floor(days, 146097)
  const inEra = rest(days, 146097)
  const ofEra = floor(inEra - floor(inEra, 1460) + floor(inEra, 36524) - floor(inEra, 146096), 365)
  const inYear = inEra - (365 * ofEra + floor(ofEra, 4) - floor(ofEra, 100))
  const shifted = floor(5 * inYear + 2, 153)
  const month = shifted < 10 ? shifted + 3 : shifted - 9
  return `${yearDigits(era * 400 + ofEra + (month < 3 ? 1 : 0))}-${two(month)}-${two(inYear - floor(153 * shifted + 2, 5) + 1)}`
}

// --- One written date --------------------------------------------------------

function point(precision: Precision, calendar: Calendar, year: number, month = 1, day = 1): Point | null {
  if (year < FIRST_YEAR || year > LAST_YEAR || month < 1 || month > 12 || day < 1 || day > monthDays(year, month, calendar)) return null
  return { precision, year, month, day, approximate: false, uncertain: false }
}

const width = (precision: Precision) => (precision === 'century' ? 100 : precision === 'decade' ? 10 : 1)

/** The first and the last day of a point. The 1st century starts with the year 1. */
function ends(at: Point, calendar: Calendar): [Point, Point] {
  if (at.precision === 'day') return [at, at]
  const day = { ...at, precision: 'day' as const }
  if (at.precision === 'month') return [day, { ...day, day: monthDays(at.year, at.month, calendar) }]
  const first = at.precision === 'century' && at.year === 0 ? 1 : at.year
  return [{ ...day, year: first }, { ...day, year: at.year + width(at.precision) - 1, month: 12, day: 31 }]
}

function shifted(at: Point, months: number, calendar: Calendar): Point {
  const all = at.year * 12 + at.month - 1 + months
  const year = floor(all, 12)
  const month = rest(all, 12) + 1
  return { ...at, year, month, day: Math.min(at.day, monthDays(year, month, calendar)) }
}

/** How far "around" reaches to each side, in months. A day reaches ten days. */
const AROUND: Record<Precision, number> = { day: 0, month: 3, year: 5 * 12, decade: 5 * 12, century: 25 * 12 }

function daysOf(at: Point, calendar: Calendar, around: boolean): [number, number] {
  let [first, last] = ends(at, calendar)
  if (!around || !at.approximate) return [dayNumber(first, calendar), dayNumber(last, calendar)]
  const months = AROUND[at.precision]
  if (!months) return [dayNumber(first, calendar) - 10, dayNumber(last, calendar) + 10]
  first = shifted(first, -months, calendar)
  last = shifted({ ...last, day: 1 }, months, calendar)
  return [dayNumber(first, calendar), dayNumber({ ...last, day: monthDays(last.year, last.month, calendar) }, calendar)]
}

/** The day, month or year right before or after `at`; for a decade or a century a year. */
function nextTo(at: Point, step: -1 | 1, calendar: Calendar): Point | null {
  const [first, last] = ends(at, calendar)
  let found: Point
  if (at.precision === 'day') {
    const day = at.day + step
    if (day >= 1 && day <= monthDays(at.year, at.month, calendar)) return { ...at, day }
    const month = shifted({ ...at, day: 1 }, step, calendar)
    found = step === 1 ? month : { ...month, day: monthDays(month.year, month.month, calendar) }
  } else if (at.precision === 'month') {
    found = shifted(at, step, calendar)
  } else {
    found = { ...at, precision: 'year', year: step === -1 ? first.year - 1 : last.year + 1 }
  }
  return found.year >= FIRST_YEAR && found.year <= LAST_YEAR ? found : null
}

// --- The value ---------------------------------------------------------------

const centuryOf = (year: number) => (year >= 0 ? floor(year, 100) + 1 : floor(1 - year, 100))

function edtfPoint(at: Point): string {
  const sign = at.approximate ? (at.uncertain ? '%' : '~') : at.uncertain ? '?' : ''
  if (at.precision === 'century') return `${at.year < 0 ? '-' : ''}${two(centuryOf(at.year) - 1)}XX${sign}` // i18n-exempt: EDTF
  if (at.precision === 'decade') return `${String(at.year / 10).padStart(3, '0')}X${sign}` // i18n-exempt: EDTF
  const month = at.precision === 'year' ? '' : `-${two(at.month)}`
  return `${yearDigits(at.year)}${month}${at.precision === 'day' ? `-${two(at.day)}` : ''}${sign}`
}

function nth(number: number): string {
  const teen = number % 100 >= 11 && number % 100 <= 13
  return `${number}${(teen ? '' : ['', 'st', 'nd', 'rd'][number % 10]) || 'th'}`
}

const yearWords = (year: number) => (year < 1 ? `${1 - year} BC` : year < 100 ? `${year} AD` : String(year))

function pointWords(at: Point, article = false): string {
  let text: string
  if (at.precision === 'century') text = `${nth(centuryOf(at.year))} century${at.year < 0 ? ' BC' : ''}`
  else if (at.precision === 'decade') text = at.year % 100 === 0 ? `decade of ${at.year}` : `${at.year}s${at.year < 100 ? ' AD' : ''}`
  else {
    const month = at.precision === 'year' ? '' : `${MONTHS[at.month - 1]} `
    text = `${at.precision === 'day' ? `${at.day} ` : ''}${month}${yearWords(at.year)}`
  }
  if (width(at.precision) > 1 && (article || at.approximate)) text = `the ${text}`
  return `${at.approximate ? 'around ' : ''}${text}${at.uncertain ? '?' : ''}`
}

const ORDER: readonly Precision[] = ['day', 'month', 'year', 'decade', 'century']

function wordsOf({ kind, start, end }: Parts, calendar: Calendar): string | null {
  if (start && end) {
    if (kind === 'date') return pointWords(start)
    return kind === 'range' ? `${pointWords(start)} \u2013 ${pointWords(end)}` : `between ${pointWords(start, true)} and ${pointWords(end, true)}`
  }
  const known = (start ?? end)!
  if (kind === 'range') return `${start ? 'since' : 'until'} ${pointWords(known, true)}`
  const beside = width(known.precision) === 1 && nextTo(known, start ? -1 : 1, calendar)
  return beside ? `${start ? 'after' : 'before'} ${pointWords(beside)}` : null
}

function dateOf(parts: Parts | null, calendar: Calendar): ScholarlyDate | null {
  if (!parts || (!parts.start && !parts.end)) return null
  const { kind, start, end } = parts
  if (start && end) {
    const [first, last] = [daysOf(start, calendar, false), daysOf(end, calendar, false)]
    if (first[0] > last[0] || first[1] > last[1]) return null
  }
  const words = wordsOf(parts, calendar)
  if (words === null) return null
  const points = [start, end].filter(at => at !== null)
  const [left, right] = [start ? edtfPoint(start) : '', end ? edtfPoint(end) : '']
  return {
    edtf: kind === 'date' ? left : kind === 'range' ? `${left || '..'}/${right || '..'}` : `[${left}..${right}]`,
    calendar,
    kind,
    precision: ORDER[Math.max(...points.map(at => ORDER.indexOf(at.precision)))]!,
    approximate: points.some(at => at.approximate),
    uncertain: points.some(at => at.uncertain),
    first: start && daysOf(start, calendar, true)[0],
    last: end && daysOf(end, calendar, true)[1],
    words: words + (calendar === 'julian' ? ' (old style)' : ''),
  }
}

// --- EDTF --------------------------------------------------------------------

function centuryPoint(count: number, beforeChrist: boolean, calendar: Calendar): Point | null {
  if (count < 1 || count > 99) return null
  return point('century', calendar, beforeChrist ? isoYear(count * 100, true) : (count - 1) * 100)
}

function readEdtfPoint(text: string, calendar: Calendar): Point | null {
  const found = EDTF.exec(text)
  if (!found) return null
  const [, minus, year, month, day, decade, century, sign] = found
  let at: Point | null
  if (century) at = centuryPoint(Number(century) + 1, !!minus, calendar)
  else if (decade) at = minus || !Number(decade) ? null : point('decade', calendar, Number(decade) * 10)
  else if (minus && !Number(year)) at = null
  else {
    const signed = minus ? -Number(year) : Number(year)
    at = point(day ? 'day' : month ? 'month' : 'year', calendar, signed, Number(month ?? 1), Number(day ?? 1))
  }
  return at && { ...at, approximate: sign === '~' || sign === '%', uncertain: sign === '?' || sign === '%' }
}

function readEdtf(text: string, calendar: Calendar): Parts | null {
  const between = text.startsWith('[') && text.endsWith(']')
  const sign = between ? '..' : '/'
  const inner = between ? text.slice(1, -1) : text
  const at = inner.indexOf(sign)
  if (at < 0) {
    const one = between ? null : readEdtfPoint(text, calendar)
    return one && { kind: 'date', start: one, end: one }
  }
  const sides = [inner.slice(0, at), inner.slice(at + sign.length)]
  if (!between && sides.includes('')) return null
  const [left, right] = between ? sides : sides.map(side => (side === '..' ? '' : side))
  const [start, end] = [readEdtfPoint(left!, calendar), readEdtfPoint(right!, calendar)]
  return (left && !start) || (right && !end) ? null : { kind: between ? 'between' : 'range', start, end }
}

// --- Text --------------------------------------------------------------------

function yearOf(text: string): number | null {
  const found = YEAR.exec(text)
  if (!found || !Number(found[2]) || (found[1] && found[3])) return null
  return isoYear(Number(found[2]), !!found[3]?.startsWith('bc'))
}

/** The year after a month. "May 44" can be 1944, or the 44th year, so it is no year. */
const writtenYear = (text: string) => (SMALL.test(text) ? null : yearOf(text))

/** -428 is 428 BC; with four digits it is the year of ISO 8601. */
const minusYear = (text: string) =>
  text.startsWith('-') && text.length < 5 ? isoYear(Number(text.slice(1)), true) : Number(text)

const monthOf = (name: string) => MONTHS.findIndex(month => month.toLowerCase().startsWith(name.slice(0, 3))) + 1

const single = (at: Point | null): Parts | null => at && { kind: 'date', start: at, end: at }

function span(first: number, last: number, calendar: Calendar): Parts | null {
  const [start, end] = [point('year', calendar, first), point('year', calendar, last)]
  return start && end && { kind: 'between', start, end }
}

function readDecade(year: number, era: string, calendar: Calendar): Parts | null {
  const years = year % 100 === 0 ? 100 : 10
  if (!year || (year < 100 && !era)) return null
  if (era.startsWith('bc')) return span(isoYear(year + years - 1, true), isoYear(year, true), calendar)
  // "The 1800s" can be ten years or a hundred: the century holds both.
  return single(years === 100 ? centuryPoint(year / 100 + 1, false, calendar) : point('decade', calendar, year))
}

/** One century, decade, year, month or day. */
function readUnit(text: string, calendar: Calendar): Parts | null {
  let found: RegExpExecArray | null
  if ((found = CENTURY.exec(text))) return single(centuryPoint(Number(found[1]), !!found[2]?.startsWith('bc'), calendar))
  if ((found = DECADE.exec(text))) return readDecade(Number(found[1]), found[2] ?? '', calendar)
  if ((found = DECADE_OF.exec(text))) return Number(found[1]) ? single(point('decade', calendar, Number(found[1]))) : null
  if ((found = MINUS_YEAR.exec(text))) return single(point('year', calendar, isoYear(Number(found[1]), true)))
  if ((found = ISO.exec(text))) {
    return single(point(found[2] ? 'month' : 'day', calendar, minusYear(found[1]!), Number(found[2] ?? found[3]), Number(found[4] ?? 1)))
  }
  if ((found = NUMERIC.exec(text))) {
    const year = Number(found[4])
    return year ? single(point('day', calendar, isoYear(Math.abs(year), year < 0), Number(found[3]), Number(found[1]))) : null
  }
  if ((found = COMPACT.exec(text))) return single(point('day', calendar, Number(found[3]), Number(found[2]), Number(found[1])))
  for (const [pattern, month, day] of [[DAY_MONTH, 2, 1], [MONTH_DAY, 1, 2]] as const) {
    found = pattern.exec(text)
    const year = found && writtenYear(found[3]!)
    if (found && year !== null) return single(point('day', calendar, year, monthOf(found[month]!), Number(found[day])))
  }
  found = MONTH_YEAR.exec(text)
  const year = found ? writtenYear(found[2]!) : yearOf(text)
  return year === null ? null : single(found ? point('month', calendar, year, monthOf(found[1]!)) : point('year', calendar, year))
}

/** The early, middle or late third of a century, decade, year or month. */
function third({ kind, start, end }: Parts, part: string, calendar: Calendar): Parts | null {
  const at = part === 'early' ? 0 : part === 'late' ? 2 : 1
  if (!start || !end || start.precision === 'day') return null
  if (start.precision === 'month') {
    const day = { ...start, precision: 'day' as const }
    const last = at === 2 ? monthDays(start.year, start.month, calendar) : at * 10 + 10
    return { kind: 'between', start: { ...day, day: at * 10 + 1 }, end: { ...day, day: last } }
  }
  if (start.precision === 'year' && kind === 'date') {
    const month = { ...start, precision: 'month' as const }
    return { kind: 'between', start: { ...month, month: at * 4 + 1 }, end: { ...month, month: at * 4 + 4 } }
  }
  const [from, to] = [ends(start, calendar)[0].year, ends(end, calendar)[1].year]
  const long = to - from > 9
  // The 1st century has no year 0, and its thirds are those of each other century.
  const begin = to - (long ? 99 : 9)
  const [first, last] = (long ? [[0, 33], [34, 66], [67, 99]] : [[0, 3], [4, 6], [7, 9]])[at]!
  return span(Math.max(begin + first!, from), begin + last!, calendar)
}

/** One date with its signs: `c. mid-19th century?`. */
function readOne(text: string, calendar: Calendar): Parts | null {
  const uncertain = text.endsWith('?')
  let left = uncertain ? text.slice(0, -1).replace(/ $/, '') : text
  const about = ABOUT.exec(left)
  left = left.slice(about?.[0].length ?? 0)
  const part = PART.exec(left)
  left = left.slice(part?.[0].length ?? 0)
  const unit = part && SMALL.test(left) ? null : readUnit(left, calendar)
  const parts = unit && part ? third(unit, part[1]!, calendar) : unit
  if (!parts) return null
  const signed = (at: Point | null) => at && { ...at, approximate: !!about, uncertain }
  return { kind: parts.kind, start: signed(parts.start), end: signed(parts.end) }
}

/**
 * What the start of a range can mean: "3" in "3-5 May 1844" is "3 May 1844".
 * The era alone comes last: "May 3 - May 5, 1844 AD" does not start in the year 3.
 */
function startsOf(left: string, right: string): string[] {
  if (ERA_END.test(left)) return [left]
  const words = right.replace(/ ?\?$/, '').split(' ')
  const shared = words.slice(1).map((_, at) => `${left} ${words.slice(words.length - 1 - at).join(' ')}`)
  if (ERA_END.test(words.at(-1)!)) shared.push(...shared.splice(0, 1))
  return SMALL.test(left) ? shared : [...shared, left]
}

function readTwo(kind: 'between' | 'range', sign: RegExp, text: string, calendar: Calendar): Parts | null {
  for (const found of text.matchAll(sign)) {
    const [left, right] = [text.slice(0, found.index), text.slice(found.index + found[0].length)]
    const end = left && right ? readOne(right, calendar) : null
    if (!end) continue
    for (const text of startsOf(left, right)) {
      const start = readOne(text, calendar)
      const parts = start && { kind, start: start.start, end: end.end }
      if (parts && dateOf(parts, calendar)) return parts
    }
  }
  return null
}

/** A time with one end: `before`, `after`, `until` and `since`. */
function readOpen(text: string, calendar: Calendar): Parts | null {
  const found = /^(before|after|until|till|since|from) (?:the )?(.*)$/.exec(text)
  const one = found && readOne(found[2]!, calendar)
  if (!found || !one?.start || !one.end) return null
  if (found[1] === 'before') return { kind: 'between', start: null, end: nextTo(one.start, -1, calendar) }
  if (found[1] === 'after') return { kind: 'between', start: nextTo(one.end, 1, calendar), end: null }
  return found[1] === 'since' || found[1] === 'from'
    ? { kind: 'range', start: one.start, end: null }
    : { kind: 'range', start: null, end: one.end }
}

/**
 * `1840-50` as `1840 - 1850`: the end is the next year with these digits. An
 * end in the next hundred years is near, as in `1999-00`: `2020-13` is a
 * month with a mistake.
 */
function shortEnd(text: string): string {
  const found = SHORT_END.exec(text)
  if (!found || RANGE_BEFORE.test(found[1]!)) return text
  const [start, end] = [Number(found[2]), Number(found[3])]
  const years = rest(end - start, 10 ** found[3]!.length)
  return years <= 10 || start % 100 < end ? `${found[1]}${found[2]} - ${start + years}` : ''
}

function readText(text: string, calendar: Calendar): Parts | null {
  const one = readOne(text, calendar)
  if (one) return one
  if (text.startsWith('between ')) return readTwo('between', / and | ?- ?/g, text.slice('between '.length), calendar)
  const open = readOpen(text, calendar)
  if (open) return open
  const plain = shortEnd(text.replace(/^from /, '').replace(SLASH, '$1 - $2'))
  if (plain.endsWith('-')) {
    const start = readOne(plain.slice(0, -1).replace(/ $/, ''), calendar)
    return start && { kind: 'range', start: start.start, end: null }
  }
  return readTwo('range', / ?- ?| to | until | till /g, plain, calendar)
}

/** What the user means with `text`; null when PRKS does not understand it. */
export function readDate(text: string): ScholarlyDate | null {
  if (text.length > MAX_CHARS || /^[ \t\r\n\u00a0]*[\u2010-\u2015]/.test(text)) return null
  let plain = text.replace(DASHED_YEARS, '$1 - $2').replace(/[\u2010-\u2015\u2212]/g, '-').replace(/[ \t\r\n\u00a0]+/g, ' ').replace(/^ | $/g, '')
  if (/[^\x00-\x7f]/.test(plain)) return null
  plain = plain.toLowerCase().replace(DOTTED_ERA, (_, before?: string, e?: string, ad?: string) =>
    before ? `bc${e ?? ''}` : ad ? 'ad' : 'ce')
  const oldStyle = OLD_STYLE.exec(plain)
  const calendar: Calendar = oldStyle ? 'julian' : 'gregorian'
  if (oldStyle) plain = plain.slice(0, oldStyle.index)
  // Four digits after a minus are what people type for 1200 BC, before they are a value of ISO 8601.
  const typed = MINUS_YEAR.test(plain.replace(/\?$/, ''))
  return (typed ? null : dateOf(readEdtf(plain.toUpperCase(), calendar), calendar)) ?? dateOf(readText(plain, calendar), calendar)
}

/** The date of a stored value; null when the value is not one that `readDate` makes. */
export function dateFromEdtf(edtf: string, calendar: Calendar = 'gregorian'): ScholarlyDate | null {
  const date = edtf.length > MAX_CHARS ? null : dateOf(readEdtf(edtf, calendar), calendar)
  return date?.edtf === edtf ? date : null
}

/** When a file was published: the fields in the order in which citations use them. */
export function dateOfWork(year: string | null, publishedDate: string | null): ScholarlyDate | null {
  const published = publishedDate ?? ''
  return readDate(SHORT_YEAR_DAY.test(published) ? published.padStart(10, '0') : published) ?? readDate(year ?? '')
}

// --- Order and periods -------------------------------------------------------

/** By the first possible day, then by the last; no date comes last. An open side counts as the known day. */
export function compareDates(one: ScholarlyDate | null, other: ScholarlyDate | null): number {
  if (!one || !other) return Number(!one) - Number(!other)
  const key = ({ first, last }: ScholarlyDate) => [(first ?? last)!, (last ?? first)!] as const
  const [mine, theirs] = [key(one), key(other)]
  return mine[0] - theirs[0] || mine[1] - theirs[1]
}

/** Whether the date can touch the period from the day `first` to the day `last`. */
export const possiblyIn = (date: ScholarlyDate, first: number, last: number): boolean =>
  (date.first === null || date.first <= last) && (date.last === null || date.last >= first)

/** Whether the whole date is in the period, and its source does not doubt it. */
export const certainlyIn = (date: ScholarlyDate, first: number, last: number): boolean =>
  !date.uncertain && date.first !== null && date.last !== null && first <= date.first && date.last <= last
