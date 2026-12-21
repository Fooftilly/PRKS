import { inject, onBeforeUnmount, type InjectionKey } from 'vue'
import { t } from '../i18n'
import { pageLeaveGuard } from '../lifecycle/page-leave-guard'
import type { LeaveAssessResult, LeaveProbe } from '../lifecycle/tab-leave'

interface EditOwner {
  tabId?: string
  destroyed?: boolean
  ui?: { argumentEditing?: boolean; personGroupEditing?: boolean }
}

export const detailEditOwnerKey: InjectionKey<EditOwner> = Symbol('detail-edit-owner')

const feature = 'detail-edit'
const editors = new WeakMap<object, { dirty: () => boolean; message: () => string }>()

/** Only the mounted editor in the departing pane may prompt. Read its live
 * fields again when leaving, including changes made by the group picker. */
export function useDetailEditLeave(
  field: 'argumentEditing' | 'personGroupEditing',
  changed: () => boolean,
  message: () => string,
): () => void {
  const owner = inject(detailEditOwnerKey, null)
  if (!owner) return () => {}
  const key = feature + ':' + String(owner.tabId ?? '')
  const dirty = (): boolean => !owner.destroyed && owner.ui?.[field] === true && changed()
  const editor = { dirty, message }
  editors.set(owner, editor)
  onBeforeUnmount(() => {
    if (editors.get(owner) !== editor) return
    editors.delete(owner)
    pageLeaveGuard().release(key)
  })
  return () => {
    if (editors.get(owner) === editor) pageLeaveGuard().sync(key, dirty(), dirty)
  }
}

export async function assessDetailEditLeave(ctx: unknown): Promise<LeaveAssessResult> {
  if (!ctx || typeof ctx !== 'object') return null
  const editor = editors.get(ctx)
  if (!editor?.dirty()) return null
  const discard = await window.prksConfirmUnsavedRouteLeave?.({
    title: t('dialogs.discard.title'),
    message: editor.message(),
  })
  return discard && editors.get(ctx) === editor ? null : { status: 'rejected-unsaved-edit', feature }
}

export function registerDetailEditLeave(target: Window): void {
  const root = target as Window & { prksTabLeave?: { registerProbe?: (probe: LeaveProbe) => void } }
  root.prksTabLeave?.registerProbe?.({ id: feature, order: 80, assess: assessDetailEditLeave })
}
