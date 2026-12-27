import { t } from '../../i18n'
import type { LeaveAssessResult, LeaveProbe } from '../../lifecycle/tab-leave'
import { changedTitles } from './records'

const FEATURE = 'passage-title'
export const PASSAGE_TITLE_LEAVE_ORDER = 70

/** `prksTabLeave` probe: a changed Passage title asks before its pane is replaced or closed. */
export async function assessPassageTitleLeave(ctx: unknown): Promise<LeaveAssessResult> {
  if (!changedTitles(ctx).length) return null
  const blocked = { status: 'rejected-unsaved-edit', feature: FEATURE } as const
  const confirm = window.prksConfirmUnsavedRouteLeave
  if (typeof confirm !== 'function') return blocked
  // No side effect: another pane can still reject a batch. A new route generation retires the draft.
  const ok = await confirm({ message: t('passages.discardBody') })
  return ok ? null : blocked
}

export function registerPassageTitleLeave(root: Window & typeof globalThis): void {
  const leave = root as Window & { prksTabLeave?: { registerProbe?: (probe: LeaveProbe) => void } }
  leave.prksTabLeave?.registerProbe?.({ id: FEATURE, order: PASSAGE_TITLE_LEAVE_ORDER, assess: assessPassageTitleLeave })
  root.prksChangedPassageTitles = changedTitles
}
