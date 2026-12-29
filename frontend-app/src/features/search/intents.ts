import { PrksApiError } from '../../api/http'
import { SAVED_VIEW_REVISION_CONFLICT, type SavedView } from '../../api/saved-views'
import { t, type LiveText } from '../../i18n'
import { savedViewRecords, SavedViewOfflineRefusal, type SavedViewRecords } from '../saved-views/records'
import { definitionFromRoute, hashFromDefinition, setSource } from './codec'
import { sameSearch } from './projection'
import { linkTarget, type Highlight } from '../highlights/model'
import { keepSearchTab, keptSearchTab, type SearchTab } from './search-tabs'
import type { SearchFormDraft, SearchRequest, SearchSource } from './types'

/** Owning TabContext fields Search intents need. Not a second route model. */
export interface SearchIntentOwner {
  tabId?: string
  isCurrent?: (generation: number) => boolean
  lastResolvedRoute?: { name?: string } | null
  route?: { name?: string } | null
}

/** An offline refusal and a stale owner stay quiet. */
export type UpdateViewOutcome =
  | { status: 'updated' }
  | { status: 'quiet' }
  /** Changed elsewhere since it was read. Updating `current` replaces that change knowingly. */
  | { status: 'conflict'; current: SavedView }
  | { status: 'deleted' }
  | { status: 'error'; message: LiveText }

export interface SearchIntents {
  /** Open the PDF at a highlight or a Passage that the search found. */
  openHighlight(row: Highlight, event: MouseEvent): void
  /** The results on show, kept while the user comes back to this search. */
  readonly tab: SearchTab
  showTab(tab: SearchTab): void
  /** Navigate this owner to the submitted search. False when stale or empty. */
  run(draft: SearchFormDraft): boolean
  /** Drop one criterion from the submitted search and keep the others. */
  removeCriterion(applied: SearchRequest, field: 'q' | 'author' | 'publisher'): void
  /** Remove every applied criterion, leaving an empty Search route. */
  clear(): void
  /** Run the submitted search again. */
  retry(): Promise<void>
  /** Open the shared Saved View modal for this owner's search. */
  saveView(): void
  /** Save the submitted search into the Saved View it was opened from, then show that view. */
  updateView(view: SavedView, applied: SearchRequest): Promise<UpdateViewOutcome>
}

function ownsSearch(owner: SearchIntentOwner | null | undefined, generation: number): owner is SearchIntentOwner {
  if (!owner || typeof owner.isCurrent !== 'function' || !owner.isCurrent(generation)) return false
  const route = owner.lastResolvedRoute || owner.route
  return !!route && route.name === 'search'
}

function definitionOf(draft: SearchFormDraft): Record<string, string> | null {
  const q = draft.q.trim()
  if (draft.any) {
    if (!q) return null
    return { mode: 'all', q, tag: '', author: '', publisher: '' }
  }
  const author = draft.author.trim()
  const publisher = draft.publisher.trim()
  if (!q && !author && !publisher) return null
  return { mode: 'advanced', q, tag: '', author, publisher }
}

/**
 * Search hashes come from the canonical query codec (`hashFromDefinition`).
 * Navigation targets the owning TabContext. Save View passes this owner's
 * canonical hash to the shared modal instead of reading `location.hash`.
 * A stale owner does neither.
 */
export function browserSearchIntents(
  owner: SearchIntentOwner | null,
  generation: number,
  canonicalHash: string,
  source: SearchSource | null = null,
  records: SavedViewRecords = savedViewRecords(),
): SearchIntents {
  function go(params: URLSearchParams): void {
    setSource(params, source)
    const query = params.toString()
    window.prksNavigate?.(query ? `#/search?${query}` : '#/search', { tabId: owner?.tabId })
  }

  function showView(id: string): UpdateViewOutcome {
    window.prksNavigate?.(`#/views/${encodeURIComponent(id)}`, { tabId: owner?.tabId })
    return { status: 'updated' }
  }

  const tabId = owner?.tabId ?? ''
  return {
    tab: keptSearchTab(tabId, canonicalHash),
    showTab: (tab) => keepSearchTab(tabId, canonicalHash, tab),
    openHighlight(row, event) {
      const intent = window.prksWorkspaceNavigationIntent?.(event) ?? 'current'
      if (intent === 'ignore') return
      event.preventDefault()
      if (!ownsSearch(owner, generation)) return
      if (row.type === 'passage') void window.prksOpenPassageFromNotes?.(row.id, owner, intent)
      else void window.prksJumpToPdfAnnotationFromNotes?.(linkTarget(row), owner, intent)
    },
    run(draft) {
      if (!ownsSearch(owner, generation)) return false
      const definition = definitionOf(draft)
      if (!definition) return false
      const navigate = window.prksNavigate
      if (typeof navigate !== 'function') return false
      navigate(hashFromDefinition(definition, source), { tabId: owner.tabId })
      return true
    },
    removeCriterion(applied, field) {
      if (!ownsSearch(owner, generation)) return
      const kept = { q: applied.q, author: applied.author, publisher: applied.publisher, [field]: '' }
      const params = new URLSearchParams()
      if (applied.any && kept.q.trim()) params.set('any', '1')
      for (const name of ['q', 'author', 'publisher'] as const) {
        const value = kept[name].trim()
        if (value) params.set(name, value)
      }
      go(params)
    },
    clear() {
      if (!ownsSearch(owner, generation)) return
      go(new URLSearchParams())
    },
    async retry() {
      if (!ownsSearch(owner, generation)) return
      await window.prksNavigate?.(canonicalHash, { tabId: owner.tabId, replace: true })
    },
    saveView() {
      if (!ownsSearch(owner, generation)) return
      window.prksOpenSavedViewModalFromCurrentSearch?.(canonicalHash)
    },
    async updateView(view, applied) {
      const still = () => ownsSearch(owner, generation)
      if (!still()) return { status: 'quiet' }
      const parsed = definitionFromRoute(applied)
      if (!parsed.ok) return { status: 'error', message: () => parsed.message }
      const search = parsed.definition
      try {
        await records.update(view.id, { name: view.name, search: { ...search } }, view.revision)
      } catch (err) {
        if (err instanceof SavedViewOfflineRefusal || !still()) return { status: 'quiet' }
        if (err instanceof PrksApiError && err.status === 404) return { status: 'deleted' }
        if (err instanceof PrksApiError && err.status === 409 && err.code === SAVED_VIEW_REVISION_CONFLICT) {
          const current = await records.get(view.id).catch(() => undefined)
          if (!still()) return { status: 'quiet' }
          if (current === null) return { status: 'deleted' }
          if (current) return sameSearch(current.search, search) ? showView(view.id) : { status: 'conflict', current }
        }
        const explained = records.actionMessage(err, '')
        return { status: 'error', message: explained ? () => explained : () => t('savedViews.error.update') }
      }
      return still() ? showView(view.id) : { status: 'quiet' }
    },
  }
}
