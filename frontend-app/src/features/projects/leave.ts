/**
 * Dirty-draft guard of the Research Project editors.
 *
 * Overview, question and link drafts are runtime-only state of the TabContext
 * that shows them. While one differs from what its editor opened on, in-app
 * leave asks with the shared unsaved-changes confirmation, and a reload or tab
 * close gets the browser's own leave warning. A pressed Save is not dirty.
 */
import { t } from '../../i18n'
import { pageLeaveGuard } from '../../lifecycle/page-leave-guard'
import type { LeaveAssessResult, LeaveProbe } from '../../lifecycle/tab-leave'

export const PROJECT_DRAFT_FEATURE = 'research-project-edit'

/** After annotation-comment 60. */
export const PROJECT_DRAFT_LEAVE_ORDER = 70

export interface ProjectDraftOwner {
  tabId?: string
  destroyed?: boolean
}

type Changed = () => boolean

const drafts = new WeakMap<object, Set<Changed>>()

function ownerDirty(owner: ProjectDraftOwner): boolean {
  if (owner.destroyed) return false
  for (const changed of drafts.get(owner) ?? []) {
    try {
      if (changed()) return true
    } catch {
      continue
    }
  }
  return false
}

function guardKey(owner: ProjectDraftOwner): string {
  return PROJECT_DRAFT_FEATURE + ':' + String(owner.tabId ?? '')
}

/**
 * Tracks one editor of `owner`; `changed` answers whether its draft is dirty
 * now. The returned release forgets it.
 */
export function trackProjectDraft(owner: ProjectDraftOwner | null | undefined, changed: Changed): () => void {
  if (!owner || typeof owner !== 'object') return () => undefined
  let set = drafts.get(owner)
  if (!set) drafts.set(owner, (set = new Set()))
  set.add(changed)
  pageLeaveGuard().hold(guardKey(owner), () => ownerDirty(owner))
  return () => {
    const current = drafts.get(owner)
    if (!current || !current.delete(changed) || current.size) return
    drafts.delete(owner)
    pageLeaveGuard().release(guardKey(owner))
  }
}

/** `prksTabLeave` probe: a dirty editor asks before it is discarded. */
export async function assessProjectDraftLeave(ctx: unknown): Promise<LeaveAssessResult> {
  if (!ctx || typeof ctx !== 'object' || !ownerDirty(ctx as ProjectDraftOwner)) return null
  const blocked = { status: 'rejected-unsaved-edit', feature: PROJECT_DRAFT_FEATURE } as const
  const confirm = window.prksConfirmUnsavedRouteLeave
  if (typeof confirm !== 'function') return blocked
  const ok = await confirm({ title: t('projects.leave.title'), message: t('projects.leave.message') })
  return ok ? null : blocked
}

export function registerProjectDraftLeave(target: Window): void {
  const root = target as Window & { prksTabLeave?: { registerProbe?: (probe: LeaveProbe) => void } }
  root.prksTabLeave?.registerProbe?.({
    id: PROJECT_DRAFT_FEATURE,
    order: PROJECT_DRAFT_LEAVE_ORDER,
    assess: assessProjectDraftLeave,
  })
}
