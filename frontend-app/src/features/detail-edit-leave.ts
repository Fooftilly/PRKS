import { inject, onBeforeUnmount, type InjectionKey } from 'vue'
import { pageLeaveGuard } from '../lifecycle/page-leave-guard'
import type { LeaveAssessResult, LeaveProbe } from '../lifecycle/tab-leave'

export type EditingFlag =
  | 'argumentEditing' | 'conceptEditing' | 'positionEditing' | 'personGroupEditing' | 'folderEditing'

export interface EditOwner {
  tabId?: string
  destroyed?: boolean
  ui?: Partial<Record<EditingFlag, boolean>>
}

export const detailEditOwnerKey: InjectionKey<EditOwner> = Symbol('detail-edit-owner')

const feature = 'detail-edit'
const editors = new WeakMap<object, Editor>()

export interface DetailEditLeave {
  /** Mirrors the draft's dirty state into the page-leave guard. */
  sync: () => void
  dirty: () => boolean
  /** Asks before an action on the page ends a changed edit; true when it may end. */
  confirmDiscard: () => Promise<boolean>
}

type Editor = { dirty: () => boolean; message: () => string }

async function discardConfirmed(owner: object, editor: Editor): Promise<boolean> {
  if (!editor.dirty()) return true
  const discard = await window.prksConfirmUnsavedRouteLeave?.({ message: editor.message() })
  return !!discard && editors.get(owner) === editor
}

/** Only the mounted editor in the departing pane may prompt. Read its live
 * fields again when leaving, including changes made by the group picker.
 * `field` is null for an editor whose pane keeps no editing flag. */
export function useDetailEditLeave(
  field: EditingFlag | null,
  changed: () => boolean,
  message: () => string,
): DetailEditLeave {
  const owner = inject(detailEditOwnerKey, null)
  if (!owner) return { sync: () => {}, dirty: () => false, confirmDiscard: async () => true }
  const key = feature + ':' + String(owner.tabId ?? '')
  const dirty = (): boolean => !owner.destroyed && (!field || owner.ui?.[field] === true) && changed()
  const editor = { dirty, message }
  editors.set(owner, editor)
  onBeforeUnmount(() => {
    if (editors.get(owner) !== editor) return
    editors.delete(owner)
    pageLeaveGuard().release(key)
  })
  return {
    sync: () => {
      if (editors.get(owner) === editor) pageLeaveGuard().sync(key, dirty(), dirty)
    },
    dirty,
    confirmDiscard: () => discardConfirmed(owner, editor),
  }
}

export async function assessDetailEditLeave(ctx: unknown): Promise<LeaveAssessResult> {
  if (!ctx || typeof ctx !== 'object') return null
  const editor = editors.get(ctx)
  if (!editor) return null
  return await discardConfirmed(ctx, editor) ? null : { status: 'rejected-unsaved-edit', feature }
}

export function registerDetailEditLeave(target: Window): void {
  const root = target as Window & { prksTabLeave?: { registerProbe?: (probe: LeaveProbe) => void } }
  root.prksTabLeave?.registerProbe?.({ id: feature, order: 80, assess: assessDetailEditLeave })
}
