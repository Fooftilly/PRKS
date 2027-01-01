import { inject, onBeforeUnmount, provide, type InjectionKey } from 'vue'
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
const editors = new WeakMap<object, Set<Editor>>()

export interface DetailEditLeave {
  /** Mirrors the draft's dirty state into the page-leave guard. */
  sync: () => void
  dirty: () => boolean
  /** Asks before an action on the page ends a changed edit; true when it may end. */
  confirmDiscard: () => Promise<boolean>
}

type Editor = { dirty: () => boolean; message: () => string }

const editorsBelowKey: InjectionKey<Set<Editor>> = Symbol('detail-editors-below')

/** The editors inside of this component, for one that can end while the page around it stays. */
export function useEditsBelow(): Pick<DetailEditLeave, 'dirty' | 'confirmDiscard'> {
  const owner = inject(detailEditOwnerKey, null)
  const below = new Set<Editor>()
  provide(editorsBelowKey, below)
  return {
    dirty: () => [...below].some((one) => one.dirty()),
    confirmDiscard: async () => {
      for (const editor of [...below]) if (owner && !await discardConfirmed(owner, editor)) return false
      return true
    },
  }
}

async function discardConfirmed(owner: object, editor: Editor): Promise<boolean> {
  if (!editor.dirty()) return true
  const discard = await window.prksConfirmUnsavedRouteLeave?.({ message: editor.message() })
  return !!discard && !!editors.get(owner)?.has(editor)
}

/** Only the mounted editors in the departing pane may prompt. Read their live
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
  const all = editors.get(owner) ?? new Set<Editor>()
  editors.set(owner, all.add(editor))
  const around = inject(editorsBelowKey, null)
  around?.add(editor)
  const anyDirty = (): boolean => [...all].some((one) => one.dirty())
  onBeforeUnmount(() => {
    all.delete(editor)
    around?.delete(editor)
    if (all.size) pageLeaveGuard().sync(key, anyDirty(), anyDirty)
    else pageLeaveGuard().release(key)
  })
  return {
    sync: () => {
      if (all.has(editor)) pageLeaveGuard().sync(key, anyDirty(), anyDirty)
    },
    dirty,
    confirmDiscard: () => discardConfirmed(owner, editor),
  }
}

export async function assessDetailEditLeave(ctx: unknown): Promise<LeaveAssessResult> {
  if (!ctx || typeof ctx !== 'object') return null
  for (const editor of [...editors.get(ctx) ?? []]) {
    if (!await discardConfirmed(ctx, editor)) return { status: 'rejected-unsaved-edit', feature }
  }
  return null
}

export function registerDetailEditLeave(target: Window): void {
  const root = target as Window & { prksTabLeave?: { registerProbe?: (probe: LeaveProbe) => void } }
  root.prksTabLeave?.registerProbe?.({ id: feature, order: 80, assess: assessDetailEditLeave })
}
