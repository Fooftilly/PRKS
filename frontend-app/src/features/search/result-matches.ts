import { t, type PlainMessageKey } from '../../i18n'
import type { SearchMatch } from '../../api/generated/openapi'
import { keyHas, keyStarts, nameFilterKey } from '../name-filter'
import { parseBangs } from './bangs'
import { BROKEN_WORD, joined } from './broken-words'
import type { SearchResultRow } from './types'

type Named = Exclude<SearchMatch['field'], 'abstract' | 'summary' | 'notes' | 'pdf' | 'transcript' | 'transcription' | 'book' | 'text'>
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
}

export interface MatchPart {
  readonly text: string
  /** The words of the search. */
  readonly hit: boolean
}

/** Where the search found a file: a named field with its value, or a longer text without it. */
export interface MatchFact {
  readonly label: string
  readonly parts: readonly MatchPart[]
}

const WORD_BREAK = /([^\p{L}\p{N}\p{M}]+)/u
const PIECES = new RegExp(`${BROKEN_WORD.source}|[\\p{L}\\p{N}\\p{M}]+|[^\\p{L}\\p{N}\\p{M}]+`, 'gu')

/** `text` in parts: each run of words that hold a word of the search is one hit. `starts`: only words that start with one, as the server finds long texts. */
export function matchParts(text: string, query: string, starts = false): MatchPart[] {
  const wanted = query.split(/[\s\-_\p{P}\p{S}]+/u).map(nameFilterKey).filter(Boolean)
  const holds = (word: string) => {
    const key = nameFilterKey(word)
    return wanted.some((needle) => (starts ? keyStarts : keyHas)(key, needle))
  }
  const parts: { text: string, hit: boolean }[] = []
  const pieces = [...text.matchAll(PIECES)].flatMap(([piece]) => (piece.includes('\n') && !holds(joined(piece)) ? piece.split(WORD_BREAK) : piece))
  for (const piece of pieces.filter(Boolean)) {
    const hit = /[\p{L}\p{N}]/u.test(piece) && holds(joined(piece))
    const last = parts.at(-1)
    const gap = parts.at(-2)
    if (hit && last && !last.hit && gap?.hit && !/[\p{L}\p{N}]/u.test(last.text)) {
      parts.splice(-2, 2, { text: gap.text + last.text + piece, hit: true })
    } else if (last && last.hit === hit) last.text += piece
    else parts.push({ text: piece, hit })
  }
  return parts
}

export function searchMatches(work: SearchResultRow, query: string): MatchFact[] {
  const found = Array.isArray(work.matches) ? work.matches as SearchMatch[] : []
  return found.flatMap(({ field, text, alias }): MatchFact[] => {
    if (field in PLACES) return [{ label: t(PLACES[field as keyof typeof PLACES]), parts: [] }]
    if (!(field in LABELS) || !text) return []
    const value = alias ? t('search.match.alias', { name: text, alias }) : text
    const parts = matchParts(value, parseBangs(query).text)
    // An ISBN is also found by its digits written together, which run over its groups.
    if (field === 'isbn' && !parts.some((part) => part.hit)) return [{ label: t(LABELS.isbn), parts: [{ text: value, hit: true }] }]
    return [{ label: t(LABELS[field as Named]), parts }]
  })
}
