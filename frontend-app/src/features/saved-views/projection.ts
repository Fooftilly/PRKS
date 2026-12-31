import { t } from '../../i18n'
import type { SavedView } from '../../api/saved-views'
import { summaryText } from '../search/codec'
import { buildSearchResultsProjection, SEARCH_NO_RESULTS } from '../search/projection'
import type { SearchResultsProjection } from '../search/types'
import type { SavedViewDefinition, SavedViewDetailAvailability, SavedViewRecord } from './types'

function text(value: unknown): string {
  return value == null ? '' : String(value)
}

export function acceptSavedViewDefinition(value: unknown): SavedViewDefinition {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    mode: text(record.mode),
    q: text(record.q),
    tag: text(record.tag),
    author: text(record.author),
    publisher: text(record.publisher),
    copy_kind: record.copy_kind === 'paper' ? 'paper' : '',
    copy_place: text(record.copy_place),
  }
}

export function acceptSavedViewRecord(value: unknown): SavedViewRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const id = text(record.id).trim()
  const revision = record.revision
  if (!id || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return null
  return {
    id,
    name: text(record.name) || t('savedViews.one'),
    search: acceptSavedViewDefinition(record.search),
    revision,
  }
}

export interface SavedViewDetailProjection {
  readonly availability: SavedViewDetailAvailability
  readonly view: SavedViewRecord | null
  readonly viewId: string
  /** `hashFromDefinition(view.search, view)`, computed by the coordinator. */
  readonly searchHash: string
  readonly results: SearchResultsProjection
  readonly generation: number
}

export const SAVED_VIEWS_EMPTY = (): string => t('savedViews.empty')
export const SAVED_VIEWS_EMPTY_HINT = (): string => t('savedViews.emptyHint')

export interface SavedViewIndexRow {
  readonly id: string
  readonly name: string
  readonly summary: string
  readonly href: string
}

/** Summary text is `summaryText` from the search query codec. This does not restate it. */
export function savedViewSummary(search: unknown): string {
  return summaryText(search)
}

/** Index rows from the typed list, in the server's order. */
export function savedViewIndexRows(views: readonly SavedView[]): SavedViewIndexRow[] {
  return views.map((view) => ({
    id: view.id,
    name: view.name || t('savedViews.one'),
    summary: savedViewSummary(view.search),
    href: `#/views/${encodeURIComponent(view.id)}`,
  }))
}

export function buildSavedViewDetailProjection(input: {
  availability?: SavedViewDetailAvailability
  view?: unknown
  viewId?: string
  searchHash?: string
  rows?: unknown
  folders?: unknown
  error?: unknown
  generation: number
}): SavedViewDetailProjection {
  const view = acceptSavedViewRecord(input.view)
  const availability: SavedViewDetailAvailability =
    input.availability === 'ready' && view ? 'ready' : input.availability === 'error' ? 'error' : 'not-found'
  const hash = text(input.searchHash)
  return {
    availability,
    view: availability === 'ready' ? view : null,
    viewId: view?.id || text(input.viewId),
    searchHash: hash.startsWith('#/search') ? hash : '#/search',
    results: buildSearchResultsProjection({
      rows: availability === 'ready' ? input.rows : [],
      folders: availability === 'ready' ? input.folders : [],
      error: availability === 'ready' ? input.error : null,
      emptyMessage: SEARCH_NO_RESULTS,
      generation: input.generation,
    }),
    generation: input.generation,
  }
}
