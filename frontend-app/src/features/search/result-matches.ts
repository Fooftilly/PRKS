import { t, type PlainMessageKey } from '../../i18n'
import type { SearchMatch } from '../../api/generated/openapi'
import { parseBangs } from './bangs'
import { foundExcerpt, matchParts, type MatchPart } from './found-text'
import type { SearchResultRow } from './types'

type Named = Exclude<SearchMatch['field'], 'abstract' | 'summary' | 'notes' | 'pdf' | 'transcript' | 'transcription' | 'book' | 'text' | 'highlights'>
const LABELS: Record<Named, PlainMessageKey> = {
  journal: 'search.match.journal',
  tag: 'search.match.tag',
  subtitle: 'search.match.subtitle',
  publisher: 'search.match.publisher',
  location: 'search.match.location',
  year: 'search.match.year',
  doi: 'search.match.doi',
  isbn: 'search.match.isbn',
  copy_place: 'search.match.copyPlace',
  archive: 'search.match.archive',
  place: 'search.match.place',
  region: 'search.match.region',
}
const PLACES: Record<Exclude<SearchMatch['field'], Named>, PlainMessageKey> = {
  abstract: 'search.match.abstract',
  summary: 'search.match.summary',
  notes: 'search.match.notes',
  pdf: 'search.match.pdf',
  transcript: 'search.match.transcript',
  transcription: 'search.match.transcription',
  book: 'search.match.book',
  text: 'search.match.text',
  highlights: 'search.match.highlights',
}

/** Where the search found a file: a named field with its value, or a longer text without it. */
export interface MatchFact {
  readonly label: string
  readonly parts: readonly MatchPart[]
}

export function searchMatches(work: SearchResultRow, query: string): MatchFact[] {
  const found = Array.isArray(work.matches) ? work.matches as SearchMatch[] : []
  return found.flatMap(({ field, text, alias }): MatchFact[] => {
    if (field in PLACES) return [{ label: t(PLACES[field as keyof typeof PLACES]), parts: [] }]
    if (!(field in LABELS) || !text) return []
    const value = alias ? t('search.match.alias', { name: text, alias }) : text
    const words = parseBangs(query).text
    const parts = field === 'region' ? foundExcerpt(value, words, 200) : matchParts(value, words)
    // An ISBN is also found by its digits written together, which run over its groups.
    if (field === 'isbn' && !parts.some((part) => part.hit)) return [{ label: t(LABELS.isbn), parts: [{ text: value, hit: true }] }]
    return [{ label: t(LABELS[field as Named]), parts }]
  })
}
