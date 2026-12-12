import { nameFilterKey } from '../features/name-filter'

/** Keep the matching passage in view while preserving the author's spelling. */
export function matchingExcerpt(value: string, query: string): string {
  const text = window.prksCanonicalConceptName(value)
  const needle = nameFilterKey(query)
  const key = nameFilterKey(text)
  const index = key.indexOf(needle)
  if (!needle || index < 0) return ''
  const limit = 160
  if (text.length <= limit) return text

  // Canonical text already has one ASCII space per whitespace run. A
  // space folded in isolation would disappear, so count it explicitly.
  // Case folding can expand a character (ß → ss). Map the start back to
  // the original text only when folding actually changed the length.
  let hit = index
  if (key.length !== text.length) {
    let offset = 0
    hit = 0
    for (const char of text) {
      offset += char === ' ' ? 1 : nameFilterKey(char).length
      if (offset > index) break
      hit += char.length
    }
  }
  const before = Math.min(48, Math.max(0, limit - needle.length))
  let start = Math.max(0, Math.min(text.length - limit, hit - before))
  const boundary = text.indexOf(' ', start)
  if (start && boundary >= start && boundary < hit) start = boundary + 1
  if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start--
  let end = start + limit
  if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end++
  return (start ? '…' : '') + window.prksCanonicalConceptName(text.slice(start, end)) + (end < text.length ? '…' : '')
}
