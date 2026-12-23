import { t, type LiveText } from '../../i18n'
import {
  savedViewActionMessage as actionMessage,
  savedViewRecords,
  SavedViewOfflineRefusal,
  type SavedViewRecords,
} from './records'
import type { SavedViewRecord } from './types'

/** Owning TabContext fields Saved View intents need. Not a second route model. */
export interface SavedViewIntentOwner {
  tabId?: string
  isCurrent?: (generation: number) => boolean
  getEntity?: (type: string) => { id?: unknown } | null
  lastResolvedRoute?: { name?: string } | null
  route?: { name?: string } | null
}

/** Edit/Delete outcome. Cancel, a stale owner, and an offline refusal stay quiet. */
export type SavedViewActionOutcome =
  | { status: 'success' }
  | { status: 'quiet' }
  | { status: 'error'; message: LiveText }

export interface SavedViewIntents {
  retryDetail(viewId: string): Promise<void>
  /** Detail. Opens the shared modal with this owner's record. */
  edit(view: SavedViewRecord): void
  /** Detail. Confirms, deletes, then sends this owner back to `#/views`. */
  remove(viewId: string): Promise<SavedViewActionOutcome>
  /** Index row. Reads that view, then opens the shared modal. */
  /** `opener` is the control focus returns to when the dialog closes. */
  editById(viewId: string, opener?: HTMLElement | null): Promise<SavedViewActionOutcome>
  /** Index row. Confirms and deletes. The shared list query refreshes the index. */
  removeFromIndex(viewId: string): Promise<SavedViewActionOutcome>
  openSearch(): void
}

const EDIT_FAILURE: LiveText = () => t('savedViews.error.edit')
const DELETE_FAILURE: LiveText = () => t('savedViews.error.delete')

function quiet(): SavedViewActionOutcome {
  return { status: 'quiet' }
}

function success(): SavedViewActionOutcome {
  return { status: 'success' }
}

function failure(message: LiveText): SavedViewActionOutcome {
  return { status: 'error', message }
}

/** The server's explanation as sent; otherwise `fallback`, resolved at render. */
function refusal(err: unknown, fallback: LiveText): LiveText {
  const explained = actionMessage(err, '')
  return explained ? () => explained : fallback
}

export const SAVED_VIEW_ENTITY = 'savedView'

function ownsIndex(owner: SavedViewIntentOwner | null | undefined, generation: number): boolean {
  if (!owner || typeof owner.isCurrent !== 'function' || !owner.isCurrent(generation)) return false
  const route = owner.lastResolvedRoute || owner.route
  return !!route && route.name === 'saved-views'
}

function ownsView(owner: SavedViewIntentOwner | null | undefined, generation: number, viewId: string): boolean {
  if (!owner || !viewId) return false
  const check = window.prksTabContextOwnsEntityRoute
  if (typeof check === 'function') {
    return check(owner, generation, SAVED_VIEW_ENTITY, viewId, 'saved-view-detail')
  }
  if (typeof owner.isCurrent !== 'function' || !owner.isCurrent(generation)) return false
  const live = owner.getEntity?.(SAVED_VIEW_ENTITY)
  return !!live && String(live.id) === String(viewId)
}

function confirmDelete(): Promise<boolean> {
  const confirm = window.prksConfirmDestructive
  if (typeof confirm !== 'function') return Promise.resolve(false)
  return confirm({
    title: t('savedViews.deleteConfirm.title'),
    message: t('savedViews.deleteConfirm.message'),
    confirmLabel: t('savedViews.deleteView'),
  })
}

/**
 * Saved View intents for one owner and generation. Reads and writes go
 * through the Saved View records service (typed client + shared QueryClient).
 * Edit opens the shared `#saved-view-modal`, whose body is `SavedViewForm.vue`.
 * `still` is this owner: a confirm that outlives the pane does not delete,
 * and a write that finishes late reports nothing to a replaced owner.
 */
export function browserSavedViewIntents(
  owner: SavedViewIntentOwner | null,
  generation: number,
  records: SavedViewRecords = savedViewRecords(),
): SavedViewIntents {
  async function removeView(viewId: string, still: () => boolean): Promise<SavedViewActionOutcome> {
    if (!(await confirmDelete()) || !still()) return quiet()
    try {
      await records.remove(viewId)
    } catch (err) {
      if (err instanceof SavedViewOfflineRefusal || !still()) return quiet()
      return failure(refusal(err, DELETE_FAILURE))
    }
    return still() ? success() : quiet()
  }

  return {
    async retryDetail(viewId) {
      // A failed read has no entity. The original pane must still own the route.
      if (!viewId || !owner?.isCurrent?.(generation)) return
      const route = owner.lastResolvedRoute || owner.route
      if (route?.name !== 'saved-view-detail') return
      await window.prksNavigate?.(`#/views/${encodeURIComponent(viewId)}`, { tabId: owner.tabId, replace: true })
    },
    edit(view) {
      if (!ownsView(owner, generation, view.id)) return
      window.prksOpenSavedViewModal?.({
        viewId: view.id,
        name: view.name,
        definition: view.search,
        baseRevision: view.revision,
      })
    },
    async remove(viewId) {
      const still = () => ownsView(owner, generation, viewId)
      if (!still()) return quiet()
      const outcome = await removeView(viewId, still)
      if (outcome.status === 'success') {
        window.prksNavigate?.('#/views', owner?.tabId ? { replace: true, tabId: owner.tabId } : { replace: true })
      }
      return outcome
    },
    async editById(viewId, opener) {
      const still = () => ownsIndex(owner, generation)
      if (!still() || !viewId) return quiet()
      let view: SavedViewRecord | null
      try {
        view = await records.get(viewId)
      } catch (err) {
        return still() ? failure(refusal(err, EDIT_FAILURE)) : quiet()
      }
      if (!still()) return quiet()
      if (!view) return failure(EDIT_FAILURE)
      window.prksOpenSavedViewModal?.({
        viewId: view.id,
        name: view.name,
        definition: view.search,
        baseRevision: view.revision,
        returnFocus: opener ?? null,
      })
      return success()
    },
    async removeFromIndex(viewId) {
      const still = () => ownsIndex(owner, generation)
      if (!still() || !viewId) return quiet()
      return removeView(viewId, still)
    },
    openSearch() {
      if (!ownsIndex(owner, generation)) return
      window.prksOpenCommandPalette?.()
    },
  }
}
