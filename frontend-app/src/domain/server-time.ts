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
    if (zoneless) {
      date = new Date(`${zoneless[1]}T${zoneless[2]}Z`)
      // `Date` rolls an impossible day such as 02-30 into the next month.
      const minute = `${zoneless[1]}T${zoneless[2].slice(0, 5)}`
      if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 16) !== minute) return null
      return date
    }
    date = new Date(text)
  }
  return Number.isNaN(date.getTime()) ? null : date
}
