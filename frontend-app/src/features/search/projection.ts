import { t, type LiveText } from '../../i18n'
import { hashFromDefinition } from './codec'
import type { SearchFailure, SearchRequest, SearchResultRow, SearchResultsProjection, SearchSource } from './types'

export const SEARCH_NO_RESULTS = (): string => t('search.noResults')
const SEARCH_NO_TAGGED_FILES = (): string => t('search.noTaggedFiles')
const SEARCH_NOTHING_TAGGED = (): string => t('search.nothingTagged')

function text(value: unknown): string {
  return value == null ? '' : String(value).trim()
}

/** Same truthiness `fetchSearch` sends as `any=1`. */
export function isAnySearch(raw: unknown): boolean {
  const value = text(raw).toLowerCase()
  return value === '1' || value === 'true' || value === 'yes'
}

export function acceptSearchRequest(params: unknown): SearchRequest {
  const record = params && typeof params === 'object' ? (params as Record<string, unknown>) : {}
  return {
    q: text(record.q),
    tag: text(record.tag),
    author: text(record.author),
    publisher: text(record.publisher),
    copy_kind: text(record.copy_kind) === 'paper' ? 'paper' : '',
    copy_place: text(record.copy_kind) === 'paper' ? text(record.copy_place) : '',
    any: isAnySearch(record.any),
  }
}

export function acceptSearchSource(params: unknown): SearchSource | null {
  if (!params || typeof params !== 'object') return null
  const { view, rev } = params as Record<string, unknown>
  const id = text(view)
  return id ? { id, revision: /^\d+$/.test(text(rev)) ? Number(rev) : null } : null
}

/** A query that is one phrase has its own quotation marks, and the heading writes a pair too. */
function unquoted(q: string): string {
  return /^["“”„‟«»]([^"“”„‟«»]+)["“”‟«»]$/u.exec(q)?.[1] ?? q
}

export function searchTitle(request: SearchRequest): string {
  const { copy_kind: paper, copy_place: place } = request
  if (!paper) return criteriaTitle(request)
  if (!request.q && !request.tag && !request.author && !request.publisher) {
    return place ? t('search.title.onPaperAt', { place }) : t('search.title.onPaper')
  }
  const title = criteriaTitle(request)
  return place ? t('search.title.andOnPaperAt', { title, place }) : t('search.title.andOnPaper', { title })
}

function criteriaTitle(request: SearchRequest): string {
  const { tag, author, publisher } = request
  const q = unquoted(request.q)
  if (tag) return t('search.title.tag', { tag })
  if (author && q && publisher) return t('search.title.queryAuthorPublisher', { q, author, publisher })
  if (author && publisher && !q) return t('search.title.authorPublisher', { author, publisher })
  if (publisher && q && !author) return t('search.title.queryPublisher', { q, publisher })
  if (publisher && !q && !author) return t('search.title.publisher', { publisher })
  if (author && q) return t('search.title.queryAuthor', { q, author })
  if (author) return t('search.title.author', { author })
  return t('search.title.query', { q })
}

export function searchEmptyMessage(request: SearchRequest): LiveText {
  return request.tag ? SEARCH_NOTHING_TAGGED : SEARCH_NO_RESULTS
}

/** Save View is offered for any non-empty request. The modal reports unsavable mixes. */
export function searchCanOfferSave(request: SearchRequest): boolean {
  return !!(request.q || request.tag || request.author || request.publisher || request.copy_kind)
}

/** Two definitions that run the same search have the same canonical hash. */
export function sameSearch(a: unknown, b: unknown): boolean {
  return hashFromDefinition(a) === hashFromDefinition(b)
}

export function acceptSearchRows(value: unknown): SearchResultRow[] {
  if (!Array.isArray(value)) return []
  const out: SearchResultRow[] = []
  for (const row of value) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    out.push(row as SearchResultRow)
  }
  return out
}

/** `error` is what `prksEffectiveSearchResults` reported for the read. */
export function acceptSearchFailure(error: unknown): SearchFailure | null {
  if (!error || typeof error !== 'object') return null
  const { refused, message } = error as { refused?: unknown; message?: unknown }
  if (refused === true && text(message)) return { message: () => text(message), canRetry: false }
  return { message: () => t('search.failed'), canRetry: true }
}

export function buildSearchResultsProjection(input: {
  rows?: unknown
  folders?: unknown
  error?: unknown
  emptyMessage?: LiveText
  generation: number
}): SearchResultsProjection {
  const folders = Array.isArray(input.folders) ? input.folders : []
  return {
    rows: acceptSearchRows(input.rows),
    folders,
    emptyMessage: folders.length ? SEARCH_NO_TAGGED_FILES : input.emptyMessage ?? SEARCH_NO_RESULTS,
    failure: acceptSearchFailure(input.error),
    generation: input.generation,
  }
}

/** Every result the list shows: files, and the Folders of a tag search. */
export function searchResultCount(results: SearchResultsProjection): number {
  return results.rows.length + results.folders.length
}

export interface SearchRouteProjection {
  readonly request: SearchRequest
  readonly source: SearchSource | null
  readonly canonicalHash: string
  readonly canOfferSave: boolean
  readonly results: SearchResultsProjection
  readonly generation: number
}

export function buildSearchRouteProjection(input: {
  request?: unknown
  canonicalHash: string
  rows?: unknown
  folders?: unknown
  error?: unknown
  generation: number
}): SearchRouteProjection {
  const request = acceptSearchRequest(input.request)
  return {
    request,
    source: acceptSearchSource(input.request),
    canonicalHash: input.canonicalHash,
    canOfferSave: searchCanOfferSave(request),
    results: buildSearchResultsProjection({
      rows: input.rows,
      folders: input.folders,
      error: input.error,
      emptyMessage: searchEmptyMessage(request),
      generation: input.generation,
    }),
    generation: input.generation,
  }
}
