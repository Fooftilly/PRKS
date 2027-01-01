import type { SearchMatch } from '../../api/generated/openapi'
import { keyIs, keyStarts, nameFilterKey } from '../name-filter'
import { serbianCyrillic, serbianLatin } from '../../serbian-script'
import { withBrokenWords } from './broken-words'
import { PHRASE, textToFindIn } from './bangs'
import type { SearchResultRow } from './types'

export const FOUND_FIELDS = ['pdf', 'transcript', 'transcription', 'book', 'text', 'place', 'region', 'notes'] as const
export type FoundField = (typeof FOUND_FIELDS)[number]

/** Where the page of a file shows what the search found: the first of `texts` that this field holds. */
export interface FoundPlace {
  readonly workId: string
  readonly field: FoundField
  readonly texts: readonly string[]
  /** The part of a picture, for a `place` or a `region`. */
  readonly region?: string
}

/** The other spellings that the server's search finds for a text: Serbian Cyrillic in Latin, "đ" and "dj" for each other. */
function spellings(text: string): string[] {
  const latin = serbianLatin(text.toLowerCase())
  const own = latin === text.toLowerCase() ? text : latin
  return [text, own, own.replace(/dj/giu, 'đ'), own.replace(/đ/giu, 'dj')]
}

const longestFirst = (words: string[]): string[] => words.sort((a, b) => b.length - a.length)

/** Find looks for one text, the search for words anywhere: the phrases, all words as typed, then the longest word, as typed and without punctuation. Cyrillic for Latin comes last. */
export function textsToFind(query: string): string[] {
  const phrases = [...query.matchAll(PHRASE)].map((match) => match.slice(1).find(Boolean) ?? '')
  const typed = query.replace(/["“”„‟«»「」]/gu, ' ').replace(/\s+/gu, ' ')
  // The word breaks of the server's `split_query`.
  const words = typed.split(/[\s\-_]+/u)
  // The server also finds a word without its comma, and the parts of "l'homme". One letter would be found everywhere.
  const parts = typed.split(/[^\p{L}\p{N}\p{M}]+/u).filter((part) => [...part].length > 1)
  const texts = [...phrases, ...(phrases.length ? [] : [typed]), ...longestFirst(words), ...longestFirst(parts)]
  const named = texts.map((text) => text.trim()).filter((text) => /[\p{L}\p{N}]/u.test(text))
  const cyrillic = named.map((text) => serbianCyrillic(serbianLatin(text.toLowerCase()).replace(/dj/gu, 'đ')))
    .filter((text) => !/[a-zđžćčš]/u.test(text))
  return [...new Set([...named.flatMap(spellings), ...cyrillic])]
}

/** For the link of a result, as JSON. None when the title or another detail holds the words. */
export function foundPlace(work: SearchResultRow, query: string): string | undefined {
  const matches = Array.isArray(work.matches) ? work.matches as SearchMatch[] : []
  const match = matches.find(({ field: name }) => (FOUND_FIELDS as readonly string[]).includes(name))
  const field = match?.field as FoundField | undefined
  const texts = field ? textsToFind(textToFindIn(query, field)) : []
  if (!field || !texts.length || typeof work.id !== 'string') return undefined
  return JSON.stringify({ workId: work.id, field, texts, ...(match?.region_id ? { region: match.region_id } : {}) } satisfies FoundPlace)
}

const keysOf = (text: string) => text.split(/[^\p{L}\p{N}\p{M}]+/u).map(nameFilterKey).filter(Boolean)

/**
 * Which of the `pages` the search found, by the first of `wanted` that one holds: its words one after the
 * other, then with the last one as the start of a word, then anywhere. A phrase in quotes ends with a whole
 * word for the server; every other word is found by its start.
 */
export function foundOn(pages: readonly string[], wanted: readonly string[]): { readonly at: number; readonly text: string } | null {
  const keys = pages.map((page) => withBrokenWords(page).map(keysOf))
  for (const text of wanted) {
    const words = keysOf(text)
    if (!words.length) continue
    const together = (last: typeof keyIs) => (page: string[]) => page.some((_, from) => words.every((word, nth) =>
      page[from + nth] !== undefined && (nth < words.length - 1 ? keyIs : last)(page[from + nth]!, word)))
    const apart = (page: string[]) => words.every((word) => page.some((key) => keyStarts(key, word)))
    for (const holds of [together(keyIs), together(keyStarts), apart]) {
      const at = keys.findIndex((ways) => ways.some(holds))
      if (at >= 0) return { at, text }
    }
  }
  return null
}
