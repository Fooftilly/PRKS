/**
 * Server activity instants (`last_opened_at`, `created_at`) are UTC written
 * as `YYYY-MM-DD HH:MM:SS[.mmm]` with no zone. `new Date()` reads that form
 * as local time, so it is read as UTC here. A value with a zone is kept.
 */
const ZONELESS = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)$/

export function parseServerInstant(value: unknown): Date | null {
  if (value === null || value === undefined || value === '') return null
  let date: Date
  if (typeof value === 'number') {
    date = new Date(value)
  } else {
    const text = String(value).trim()
    const zoneless = ZONELESS.exec(text)
    date = new Date(zoneless ? `${zoneless[1]}T${zoneless[2]}Z` : text)
  }
  return Number.isNaN(date.getTime()) ? null : date
}
