import type { SearchMatch } from '../../api/generated/openapi'
import type { SearchResultRow } from './types'

/** Where the page of a file shows what the search found: the first of `texts` that this field holds. */
export interface FoundPlace {
  readonly workId: string
  readonly field: 'pdf' | 'notes'
  readonly texts: readonly string[]
}

const PHRASE = /"([^"]+)"|[“”„‟]([^“”„‟"]+)[“”‟"]|«([^«»]+)»|»([^«»]+)«|「([^「」]+)」/gu
const MOST_TEXTS = 9

/** Find looks for one text, the search for words anywhere: the phrases, all words as typed, then the longest word. */
export function textsToFind(query: string): string[] {
  const phrases = [...query.matchAll(PHRASE)].map((match) => match.slice(1).find(Boolean) ?? '')
  const typed = query.replace(/["“”„‟«»「」]/gu, ' ').replace(/\s+/gu, ' ')
  // The word breaks of the server's `split_query`.
  const words = typed.split(/[\s\-_]+/u)
  const texts = [...phrases, ...(phrases.length ? [] : [typed]), ...words.sort((a, b) => b.length - a.length)]
  return [...new Set(texts.map((text) => text.trim()).filter((text) => /[\p{L}\p{N}]/u.test(text)))].slice(0, MOST_TEXTS)
}

/** For the link of a result, as JSON. None when the title or another detail holds the words. */
export function foundPlace(work: SearchResultRow, query: string): string | undefined {
  const matches = Array.isArray(work.matches) ? work.matches as SearchMatch[] : []
  const field = matches.map((match) => match.field).find((name) => name === 'pdf' || name === 'notes')
  const texts = textsToFind(query)
  if (!field || !texts.length || typeof work.id !== 'string') return undefined
  return JSON.stringify({ workId: work.id, field, texts } satisfies FoundPlace)
}
