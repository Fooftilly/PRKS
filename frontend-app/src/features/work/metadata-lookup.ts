import { t, type PlainMessageKey } from '../../i18n'
import { LOOKUP_FIELDS, type ImportedFields, type LookupField } from '../../api/metadata-lookup'

const LOOKUP_LABELS: Record<LookupField, PlainMessageKey> = {
  title: 'work.lookup.field.title',
  author_text: 'work.lookup.field.authorText',
  doc_type: 'work.lookup.field.docType',
  year: 'work.lookup.field.year',
  published_date: 'work.lookup.field.publishedDate',
  journal: 'work.lookup.field.journal',
  publisher: 'work.lookup.field.publisher',
  location: 'work.lookup.field.location',
  edition: 'work.lookup.field.edition',
  volume: 'work.lookup.field.volume',
  issue: 'work.lookup.field.issue',
  pages: 'work.lookup.field.pages',
  isbn: 'work.lookup.field.isbn',
  doi: 'work.lookup.field.doi',
  abstract: 'work.lookup.field.abstract',
}

export interface LookupRow {
  field: LookupField
  label: string
  /** The value as the form shows it. */
  found: string
  current: string
  /** Chosen at first only where the form is empty, so nothing typed is replaced unasked. */
  preselected: boolean
}

/** The form shows a date as dd/mm/yyyy; a lookup answers YYYY-MM-DD. */
export function lookupFormValue(field: LookupField, value: string): string {
  const iso = field === 'published_date' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null
  return iso ? `${iso[3]}/${iso[2]}/${iso[1]}` : value
}

type DateParts = [number, number?, number?]
/** The years a Year field spans, and the month and day when it names one. */
interface YearSpan { from: number, to: number, month?: number, day?: number }

/*
 * The Year forms csl_format.py reads as a date. A padded month, or a day, makes
 * YYYY-M(-D) an ISO date, read first; 2019-20 and 1998-9 are ranges of years.
 */
const YEAR_ISO_RE = /^(\d{4})-(?:(0[1-9]|1[0-2])|(0?[1-9]|1[0-2])-(\d{1,2}))$/
const YEAR_ERA_RE = /^(\d{1,4})(?:\s*(BCE|BC|CE|AD))?$/i
const YEAR_RANGE_RE = /^(\d{1,4})\s*[-–—/]\s*(\d{1,4})$/

function yearSpan(value: string): YearSpan | null {
  const iso = YEAR_ISO_RE.exec(value)
  if (iso) {
    const year = Number(iso[1])
    return iso[2] ? { from: year, to: year, month: Number(iso[2]) } : { from: year, to: year, month: Number(iso[3]), day: Number(iso[4]) }
  }
  const era = YEAR_ERA_RE.exec(value)
  if (era) {
    // As in CSL, a year before the common era is negative.
    const year = era[2] && /^BC/i.test(era[2]) ? -Number(era[1]) : Number(era[1])
    return { from: year, to: year }
  }
  const range = YEAR_RANGE_RE.exec(value)
  if (!range) return null
  const from = Number(range[1])
  let to = Number(range[2])
  const digits = (range[2] as string).length
  if (digits < (range[1] as string).length) {
    // An abbreviated end is the first year after the start that ends in those digits: 1998-99 is 1999, 1999-00 is 2000.
    const step = 10 ** digits
    to = from - (from % step) + to
    if (to <= from) to += step
  }
  return to > from ? { from, to } : null
}

/** Published Date holds dd/mm/yyyy, or YYYY-MM-DD from a lookup. */
function publishedParts(value: string): DateParts | null {
  const form = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value)
  if (form) return [Number(form[3]), Number(form[2]), Number(form[1])]
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(value)
  return iso ? [Number(iso[1]), Number(iso[2]), Number(iso[3])] : null
}

/** A value PRKS cannot read is no evidence of a disagreement, so only readable parts are compared. */
function datesAgree(year: string, date: string): boolean {
  const span = yearSpan(year)
  const parts = publishedParts(date)
  if (!span || !parts) return true
  const [onYear, onMonth, onDay] = parts
  if (onYear < span.from || onYear > span.to) return false
  if (span.month !== undefined && onMonth !== undefined && span.month !== onMonth) return false
  return span.day === undefined || onDay === undefined || span.day === onDay
}

/** Year and Published Date after Copy, when the chosen rows leave them disagreeing. */
export function lookupDateConflict(
  rows: readonly LookupRow[],
  chosen: ReadonlySet<LookupField>,
  current: Partial<Record<LookupField, string>>,
): { year: string, published_date: string } | null {
  if (!chosen.has('year') && !chosen.has('published_date')) return null
  const after = (field: 'year' | 'published_date') => {
    const row = rows.find((candidate) => candidate.field === field)
    return row && chosen.has(field) ? row.found : (current[field] ?? '').trim()
  }
  const year = after('year')
  const published_date = after('published_date')
  return datesAgree(year, published_date) ? null : { year, published_date }
}

/** The found fields this form takes and does not already hold, in review order. */
export function lookupRows(
  found: ImportedFields,
  current: Partial<Record<LookupField, string>>,
  accepted: readonly LookupField[],
): LookupRow[] {
  const rows: LookupRow[] = []
  for (const field of LOOKUP_FIELDS) {
    const raw = found[field]
    if (!accepted.includes(field) || typeof raw !== 'string' || !raw.trim()) continue
    const value = lookupFormValue(field, raw.trim())
    const now = (current[field] ?? '').trim()
    if (value === now) continue
    rows.push({ field, label: t(LOOKUP_LABELS[field]), found: value, current: now, preselected: !now })
  }
  // Year and Published Date are one choice: a preselection that would leave them disagreeing waits for the user.
  const preselected = new Set(rows.filter((row) => row.preselected).map((row) => row.field))
  if (lookupDateConflict(rows, preselected, current)) {
    for (const row of rows) if (row.field === 'year' || row.field === 'published_date') row.preselected = false
  }
  return rows
}
