import { nameFilterKey } from '../features/name-filter'

/** Keep the matching passage in view while preserving the author's spelling. */
export function matchingExcerpt(value: string, query: string): string {
  const text = window.prksCanonicalConceptName(value)
  const range = matchRange(text, query)
  if (!range) return ''
  const limit = 160
  if (text.length <= limit) return text

  const hit = range.start
  const needle = range.end - range.start
  const before = Math.min(48, Math.max(0, limit - needle))
  let start = Math.max(0, Math.min(text.length - limit, hit - before))
  const boundary = text.indexOf(' ', start)
  if (start && boundary >= start && boundary < hit) start = boundary + 1
  if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start--
  let end = start + limit
  if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end++
  return (start ? '…' : '') + window.prksCanonicalConceptName(text.slice(start, end)) + (end < text.length ? '…' : '')
}

/** Where a folded query hits `text`, as whole characters of the displayed spelling. */
export function matchRange(text: string, query: string): { start: number; end: number } | null {
  const typed = window.prksKeySpellings(nameFilterKey(query))
  const keys = window.prksKeySpellings(nameFilterKey(text))
  const spelling = typed[0] ? keys.findIndex((key, i) => key.includes(typed[i])) : -1
  if (spelling < 0) return null
  const needle = typed[spelling]
  const key = keys[spelling]
  const index = key.indexOf(needle)
  if (key === text.toLowerCase()) return { start: index, end: index + needle.length }
  // A space folded in isolation would disappear, so count it explicitly.
  // Folding can change the length of a character (ß → ss); both ends cover it whole.
  let offset = 0
  let start = 0
  let end = 0
  for (const char of text.match(/\P{M}\p{M}*|\p{M}+/gu) ?? []) {
    offset += char === ' ' ? 1 : window.prksKeySpellings(nameFilterKey(char))[spelling].length
    end += char.length
    if (offset <= index) start = end
    if (offset >= index + needle.length) break
  }
  return { start, end }
}
