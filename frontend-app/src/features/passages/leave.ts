import { t } from '../../i18n'
import type { LeaveAssessResult, LeaveProbe } from '../../lifecycle/tab-leave'
import { DRAFT_KEY, type TitleDraft } from './records'

const FEATURE = 'passage-title'
export const PASSAGE_TITLE_LEAVE_ORDER = 70

interface Owner {
  generation?: unknown
  ui?: Record<string, unknown>
}

/** `prksTabLeave` probe: a changed Passage title asks before its pane is replaced or closed. */
export async function assessPassageTitleLeave(ctx: unknown): Promise<LeaveAssessResult> {
  const owner = ctx && typeof ctx === 'object' ? (ctx as Owner) : null
  const held = owner?.ui?.[DRAFT_KEY] as (TitleDraft & { generation?: unknown }) | undefined
  if (!owner?.ui || !held || held.generation !== owner.generation || held.value === held.base.title) return null
  const blocked = { status: 'rejected-unsaved-edit', feature: FEATURE } as const
  const confirm = window.prksConfirmUnsavedRouteLeave
  if (typeof confirm !== 'function') return blocked
  const ok = await confirm({ title: t('passages.discardTitle'), message: t('passages.discardBody') })
  if (!ok) return blocked
  delete owner.ui[DRAFT_KEY]
  return null
}

export function registerPassageTitleLeave(root: Window & typeof globalThis): void {
  const leave = root as Window & { prksTabLeave?: { registerProbe?: (probe: LeaveProbe) => void } }
  leave.prksTabLeave?.registerProbe?.({ id: FEATURE, order: PASSAGE_TITLE_LEAVE_ORDER, assess: assessPassageTitleLeave })
}
