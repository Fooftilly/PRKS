/**
 * Dirty-draft guard of the Playlist edit form (#1584, #400).
 *
 * The form's draft is runtime-only state of the TabContext that shows it
 * (DESIGN.md "People and profiles"). While it differs from what Edit opened
 * on, in-app leave asks with the shared unsaved-changes confirmation, Done
 * saves it, and a reload or tab close gets the browser's own leave warning.
 * The form's Cancel and Save are not guarded: they end the session on purpose. A pressed Save is not dirty: it outlives the route and
 * the form, and holds the reload warning until its write is queued.
 */
import { t } from '../../i18n'
import { pageLeaveGuard } from '../../lifecycle/page-leave-guard'
import type { LeaveAssessResult, LeaveProbe } from '../../lifecycle/tab-leave'

export const PLAYLIST_EDIT_FEATURE = 'playlist-edit'

/** The leave probe's order, after pdf-sync 10, person-profile 20, work-metadata 30 and processing-queue 40. */
export const PLAYLIST_EDIT_LEAVE_ORDER = 50

/** The owner fields the guard reads. */
export interface PlaylistEditLeaveOwner {
  tabId?: string
  destroyed?: boolean
  ui?: { playlistEditing?: boolean }
}

/** The form an owner shows: `changed` answers whether its draft differs from what Edit opened on. */
interface PlaylistEditForm {
  changed: () => boolean
  save: () => void
}

const forms = new WeakMap<object, PlaylistEditForm>()

function formDirty(owner: PlaylistEditLeaveOwner, form: PlaylistEditForm): boolean {
  if (owner.destroyed || forms.get(owner) !== form || owner.ui?.playlistEditing !== true) return false
  try {
    return form.changed()
  } catch {
    return false
  }
}

function guardKey(owner: PlaylistEditLeaveOwner): string {
  return PLAYLIST_EDIT_FEATURE + ':' + String(owner.tabId ?? '')
}

/** Holds the browser leave warning exactly while the form `owner` shows is dirty. */
export function syncPlaylistEditLeaveGuard(owner: PlaylistEditLeaveOwner | null | undefined): void {
  if (!owner || typeof owner !== 'object') return
  const form = forms.get(owner)
  if (!form) {
    pageLeaveGuard().release(guardKey(owner))
    return
  }
  const still = () => formDirty(owner, form)
  pageLeaveGuard().sync(guardKey(owner), still(), still)
}

/** Makes `form` the form `owner` shows. The returned release forgets it, unless a newer form replaced it. */
export function trackPlaylistEditForm(
  owner: PlaylistEditLeaveOwner | null | undefined,
  form: PlaylistEditForm,
): () => void {
  if (!owner || typeof owner !== 'object') return () => undefined
  forms.set(owner, form)
  syncPlaylistEditLeaveGuard(owner)
  return () => {
    if (forms.get(owner) !== form) return
    forms.delete(owner)
    syncPlaylistEditLeaveGuard(owner)
  }
}

let saveHolds = 0

/**
 * Holds the browser leave warning while a pressed Save of a Playlist form has
 * not reached the durable queue. It outlives the form: in-app leave lets the
 * Save finish, but a reload or tab close would end it. It warns only while
 * `active` answers true, so a Save the form's Cancel abandoned does not warn.
 * Returns its release.
 */
export function holdPlaylistSave(active: () => boolean): () => void {
  saveHolds += 1
  // Not keyed by tab: a route change releases its tab's holds, and this Save outlives the route.
  const key = 'playlist-save:' + String(saveHolds)
  pageLeaveGuard().hold(key, active)
  return () => pageLeaveGuard().release(key)
}

/**
 * `prksTabLeave` probe: a dirty form asks before it is discarded. Keep editing refuses; Discard changes approves.
 */
export async function assessPlaylistEditLeave(ctx: unknown): Promise<LeaveAssessResult> {
  if (!ctx || typeof ctx !== 'object') return null
  const owner = ctx as PlaylistEditLeaveOwner
  const form = forms.get(owner)
  if (!form || !formDirty(owner, form)) return null
  const blocked = { status: 'rejected-unsaved-edit', feature: PLAYLIST_EDIT_FEATURE } as const
  const confirm = window.prksConfirmUnsavedRouteLeave
  if (typeof confirm !== 'function') return blocked
  const ok = await confirm({ message: t('playlists.leaveMessage') })
  return ok ? null : blocked
}

/** Done with unsaved fields saves them, and the save ends the session. Answers whether it did. */
export function savePlaylistEditForm(ctx: unknown): boolean {
  if (!ctx || typeof ctx !== 'object') return false
  const form = forms.get(ctx)
  if (!form || !formDirty(ctx, form)) return false
  form.save()
  return true
}

export function registerPlaylistEditLeave(target: Window): void {
  const root = target as Window & { prksTabLeave?: { registerProbe?: (probe: LeaveProbe) => void } }
  root.prksTabLeave?.registerProbe?.({
    id: PLAYLIST_EDIT_FEATURE,
    order: PLAYLIST_EDIT_LEAVE_ORDER,
    assess: assessPlaylistEditLeave,
  })
  target.prksSavePlaylistEditForm = savePlaylistEditForm
}
