/**
 * Canonical Search / Saved View query codec.
 *
 * One implementation. Vue imports these functions. The maintainer build also
 * emits them as the classic script `frontend/js/search-query-codec.js`, whose
 * global `prksSearchQueryCodec` is the only legacy bridge.
 *
 * This module does not parse hashes. `parseRoute` in `routing/route-model.ts`
 * is the only hash parser. A search definition is already-parsed route params.
 */
import { t } from '../../i18n'
import type { CopyKind, SearchSource } from './types'

export const SEARCH_UNSAVABLE_MESSAGE = (): string => t('search.unsavable')

export interface SearchDefinition {
  readonly mode: 'all' | 'tag' | 'advanced'
  readonly q: string
  readonly tag: string
  readonly author: string
  readonly publisher: string
  readonly copy_kind: CopyKind
  readonly copy_place: string
}

export interface SearchDefinitionFailure {
  readonly ok: false
  readonly empty?: true
  readonly unsavable: true
  readonly message: string
}

export interface SearchDefinitionSuccess {
  readonly ok: true
  readonly definition: SearchDefinition
}

export type SearchDefinitionResult = SearchDefinitionSuccess | SearchDefinitionFailure

/** The filters a tag search and an advanced search take. */
export interface SearchFilters {
  readonly author: string
  readonly publisher: string
  readonly copy_kind: CopyKind
  readonly copy_place: string
}

export interface SearchFetchOptions {
  readonly q: string
  readonly tag: string | null
  readonly options: { readonly any: '1' } | SearchFilters
}

function recordOf(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object') return value as Record<string, unknown>
  return {}
}

function paramsFromRoute(route: unknown): Record<string, unknown> {
  const record = recordOf(route)
  const params = record.params
  if (params && typeof params === 'object') return params as Record<string, unknown>
  return record
}

function truthyAny(raw: unknown): boolean {
  const anyRaw = raw == null ? '' : raw
  return (
    anyRaw === '1' ||
    String(anyRaw).trim().toLowerCase() === 'true' ||
    String(anyRaw).trim().toLowerCase() === 'yes'
  )
}

function trimmed(value: unknown): string {
  return String(value || '').trim()
}

function filtersOf(record: Record<string, unknown>): SearchFilters {
  const paper = trimmed(record.copy_kind) === 'paper'
  return {
    author: trimmed(record.author),
    publisher: trimmed(record.publisher),
    copy_kind: paper ? 'paper' : '',
    copy_place: paper ? trimmed(record.copy_place) : '',
  }
}

const NO_FILTERS: SearchFilters = { author: '', publisher: '', copy_kind: '', copy_place: '' }

function hasFilter(filters: SearchFilters): boolean {
  return Object.values(filters).some(Boolean)
}

/** Sets every filter that filters, in one order. */
export function setFilters(params: URLSearchParams, filters: SearchFilters): void {
  for (const name of ['author', 'publisher', 'copy_kind', 'copy_place'] as const) {
    if (filters[name]) params.set(name, filters[name])
  }
}

function unsavable(empty = false): SearchDefinitionFailure {
  return empty
    ? { ok: false, empty: true, unsavable: true, message: SEARCH_UNSAVABLE_MESSAGE() }
    : { ok: false, unsavable: true, message: SEARCH_UNSAVABLE_MESSAGE() }
}

/** Route params → a savable definition, or the existing unsavable result. */
export function definitionFromRoute(route: unknown): SearchDefinitionResult {
  const params = paramsFromRoute(route)
  const q = trimmed(params.q)
  const tag = trimmed(params.tag)
  const filters = filtersOf(params)
  const any = truthyAny(params.any)
  if (!q && !tag && !hasFilter(filters)) return unsavable(true)
  if (any && (tag || hasFilter(filters))) return unsavable()
  if (tag && q) return unsavable()
  if (any) {
    if (!q) return unsavable()
    return {
      ok: true,
      definition: { mode: 'all', q, tag: '', ...NO_FILTERS },
    }
  }
  if (tag) {
    return {
      ok: true,
      definition: { mode: 'tag', q: '', tag, ...filters },
    }
  }
  return {
    ok: true,
    definition: { mode: 'advanced', q, tag: '', ...filters },
  }
}

export function setSource(params: URLSearchParams, source: SearchSource | null): void {
  if (!source) return
  params.set('view', source.id)
  if (source.revision !== null) params.set('rev', String(source.revision))
}

/**
 * Definition → canonical `#/search?...`. Parameter order follows mode.
 * `source` is the Saved View the search refines.
 */
export function hashFromDefinition(definition: unknown, source: SearchSource | null = null): string {
  const d = recordOf(definition)
  const p = new URLSearchParams()
  const mode = String(d.mode || '')
  const q = trimmed(d.q)
  const tag = trimmed(d.tag)
  if (mode === 'all') {
    p.set('any', '1')
    if (q) p.set('q', q)
  } else if (mode === 'tag') {
    if (tag) p.set('tag', tag)
    setFilters(p, filtersOf(d))
  } else {
    if (q) p.set('q', q)
    setFilters(p, filtersOf(d))
  }
  setSource(p, source)
  return '#/search?' + p.toString()
}

/** Saved definition → the `fetchSearch` arguments the coordinator already uses. */
export function optionsFromDefinition(definition: unknown): SearchFetchOptions {
  const d = recordOf(definition)
  const q = trimmed(d.q)
  const tag = trimmed(d.tag)
  const options = filtersOf(d)
  if (d.mode === 'all') return { q, tag: null, options: { any: '1' } }
  if (d.mode === 'tag') return { q: '', tag, options }
  return { q, tag: null, options }
}

/** Saved View summary. Display text is not re-trimmed. */
export function summaryText(definition: unknown): string {
  const d = recordOf(definition)
  const parts: string[] = []
  if (d.mode === 'all') return t('search.summary.all', { q: String(d.q || '') })
  if (d.mode === 'tag') parts.push(t('search.summary.tag', { tag: String(d.tag || '') }))
  else if (d.q) parts.push(t('search.summary.keywords', { q: String(d.q) }))
  if (d.author) parts.push(t('search.summary.author', { author: String(d.author) }))
  if (d.publisher) parts.push(t('search.summary.publisher', { publisher: String(d.publisher) }))
  if (d.copy_kind === 'paper') {
    parts.push(d.copy_place ? t('search.summary.onPaperAt', { place: String(d.copy_place) }) : t('search.summary.onPaper'))
  }
  return parts.join(t('search.summary.separator'))
}
