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
  return rows
}
