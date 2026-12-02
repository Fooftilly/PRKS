import { LOOKUP_FIELDS, type ImportedFields, type LookupField } from '../../api/metadata-lookup'

export const LOOKUP_LABELS: Record<LookupField, string> = {
  title: 'Title',
  author_text: 'Author (text)',
  doc_type: 'Document type',
  year: 'Year',
  published_date: 'Published Date',
  journal: 'Journal',
  publisher: 'Publisher',
  location: 'Location',
  edition: 'Edition',
  volume: 'Volume',
  issue: 'Issue',
  pages: 'Pages',
  isbn: 'ISBN',
  doi: 'DOI',
  abstract: 'Abstract',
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

type DateParts = [string, string?, string?]

/** Year holds YYYY, YYYY-MM or YYYY-MM-DD; Published Date holds dd/mm/yyyy, or YYYY-MM-DD from a lookup. */
function dateParts(field: 'year' | 'published_date', value: string): DateParts | null {
  const iso = /^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?$/.exec(value)
  if (iso) return [iso[1] as string, iso[2], iso[3]]
  const form = field === 'published_date' ? /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value) : null
  return form ? [form[3] as string, form[2], form[1]] : null
}

/** A value PRKS cannot read is no evidence of a disagreement, so only readable parts are compared. */
function datesAgree(year: string, date: string): boolean {
  const a = dateParts('year', year)
  const b = dateParts('published_date', date)
  if (!a || !b) return true
  return a.every((part, index) => part === undefined || b[index] === undefined || part === b[index])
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
    rows.push({ field, label: LOOKUP_LABELS[field], found: value, current: now, preselected: !now })
  }
  // Year and Published Date are one choice: a preselection that would leave them disagreeing waits for the user.
  const preselected = new Set(rows.filter((row) => row.preselected).map((row) => row.field))
  if (lookupDateConflict(rows, preselected, current)) {
    for (const row of rows) if (row.field === 'year' || row.field === 'published_date') row.preselected = false
  }
  return rows
}
