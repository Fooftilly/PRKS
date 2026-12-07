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

/** One tracked editor. `sync` after its draft, open or busy state changes; `release` on unmount. */
export interface ProjectDraftGuard {
  sync(): void
  release(): void
}

function syncOwner(owner: ProjectDraftOwner): void {
  const still = () => ownerDirty(owner)
  pageLeaveGuard().sync(guardKey(owner), still(), still)
}

/** Tracks one editor of `owner`; `changed` answers whether its draft is dirty now. */
export function trackProjectDraft(owner: ProjectDraftOwner | null | undefined, changed: Changed): ProjectDraftGuard {
  if (!owner || typeof owner !== 'object') return { sync: () => undefined, release: () => undefined }
  let set = drafts.get(owner)
  if (!set) drafts.set(owner, (set = new Set()))
  set.add(changed)
  syncOwner(owner)
  return {
    sync: () => {
      if (drafts.get(owner)?.has(changed)) syncOwner(owner)
    },
    release: () => {
      const current = drafts.get(owner)
      if (!current || !current.delete(changed)) return
      if (!current.size) drafts.delete(owner)
      syncOwner(owner)
    },
  }
}

/** Drops every tracked editor of `owner`: its Project is gone, so no draft can still be saved. */
export function releaseProjectDrafts(owner: ProjectDraftOwner | null | undefined): void {
  if (!owner || typeof owner !== 'object' || !drafts.delete(owner)) return
  syncOwner(owner)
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
