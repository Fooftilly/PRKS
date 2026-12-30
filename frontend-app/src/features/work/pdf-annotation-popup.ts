/**
 * Paints the anchored annotation comment popup for one TabContext.
 * The pdf runtime owns the session. This module only mounts the surface
 * and forwards intents.
 */
import { t } from '../../i18n'
import { h, reactive, render } from 'vue'
import {
  intentCloseWorkPdfAnnotationPopup,
  intentDeleteWorkPdfAnnotationPopup,
  intentQuoteWorkPdfAnnotationPopup,
  intentSaveWorkPdfAnnotationComment,
  intentSetWorkPdfHighlightMeaning,
  readWorkPdfAnnotationPopup,
  type WorkPdfAnnotationPopupCapture,
} from './pdf-adapter'
import WorkPdfAnnotationPopup, { type AnnotationPopupView } from './WorkPdfAnnotationPopup.vue'
import { commentMargin } from './comment-margin'
import type { NamedMeaning } from './highlight-meanings'
import { pageLeaveGuard } from '../../lifecycle/page-leave-guard'
import type { LeaveAssessResult, LeaveProbe } from '../../lifecycle/tab-leave'

export const ANNOTATION_COMMENT_FEATURE = 'pdf-annotation-comment'

/** The leave probe's order, after the other draft probes (10 to 50). */
export const ANNOTATION_COMMENT_LEAVE_ORDER = 60

export interface AnnotationPopupOwner {
  tabId?: unknown
  destroyed?: boolean
  root?: ParentNode | null
  generation?: number
  isCurrent?: (generation: number) => boolean
  getResource?: (name: string) => unknown
  query?: (selector: string) => Element | null
}

interface PopupSession {
  host: HTMLElement
  state: AnnotationPopupView
  draft: string
  /** A save still running: leaving waits for its outcome. */
  saving: Promise<void> | null
}

const sessions = new Map<string, PopupSession>()
const owners = new Map<string, AnnotationPopupOwner>()

function emptyView(): AnnotationPopupView {
  return {
    open: false,
    annId: '',
    epoch: 0,
    comment: '',
    meta: '',
    pageIndex: null,
    generation: null,
    deletable: false,
    quotable: false,
    highlight: null,
  }
}

function tabIdOf(ctx: { tabId?: unknown } | null | undefined): string {
  if (!ctx || ctx.tabId == null || ctx.tabId === '') return ''
  return String(ctx.tabId)
}

function ensureHost(ctx: AnnotationPopupOwner): HTMLElement | null {
  const root = ctx.root
  if (!(root instanceof HTMLElement)) return null
  const existing = root.querySelector('[data-prks-role="pdf-annotation-popup-host"]')
  if (existing instanceof HTMLElement) return existing
  const pane = root.querySelector('.work-pdf-pane')
  const parent = pane instanceof HTMLElement ? pane : root
  const host = document.createElement('div')
  host.setAttribute('data-prks-role', 'pdf-annotation-popup-host')
  parent.appendChild(host)
  return host
}

function anchorFor(ctx: AnnotationPopupOwner, annId: string): HTMLElement | null {
  const root = ctx.root
  if (!(root instanceof HTMLElement) || !annId) return null
  const nodes = root.querySelectorAll('[data-prks-role="pdf-annotation-anchor"]')
  for (const node of nodes) {
    if (!(node instanceof HTMLElement)) continue
    if (node.getAttribute('data-prks-annotation-id') === annId) return node
  }
  return null
}

function boundaryFor(ctx: AnnotationPopupOwner): HTMLElement | null {
  const root = ctx.root
  if (!(root instanceof HTMLElement)) return null
  const pane = root.querySelector('.work-pdf-pane')
  return pane instanceof HTMLElement ? pane : null
}

function unmount(session: PopupSession | undefined): void {
  if (session) render(null, session.host)
}

function guardKey(tabId: string): string {
  return ANNOTATION_COMMENT_FEATURE + ':' + tabId
}

/** The open popup of `tabId` holds a comment that differs from the saved one. */
function commentDirty(tabId: string): boolean {
  const session = sessions.get(tabId)
  const owner = owners.get(tabId)
  if (!session || !owner || owner.destroyed || !session.state.open) return false
  // Save trims the comment, so whitespace alone is not a change.
  const draft = session.draft.trim()
  return draft !== session.state.comment.trim()
}

/** The open popup of this tab holds a comment that nothing has saved. */
export function workPdfCommentUnsaved(ctx: { tabId?: unknown } | null | undefined): boolean {
  return commentDirty(tabIdOf(ctx))
}

function syncLeaveGuard(tabId: string): void {
  const still = () => commentDirty(tabId)
  pageLeaveGuard().sync(guardKey(tabId), still(), still)
}

export function dismissWorkPdfAnnotationPopup(ctx?: { tabId?: unknown }): void {
  if (ctx && ctx.tabId != null && ctx.tabId !== '') {
    const tabId = String(ctx.tabId)
    const session = sessions.get(tabId)
    sessions.delete(tabId)
    owners.delete(tabId)
    unmount(session)
    commentMargin(tabId).editing = ''
    pageLeaveGuard().release(guardKey(tabId))
    return
  }
  for (const [tabId, session] of sessions) {
    unmount(session)
    commentMargin(tabId).editing = ''
    pageLeaveGuard().release(guardKey(tabId))
  }
  sessions.clear()
  owners.clear()
}

function applyRead(state: AnnotationPopupView, ctx: AnnotationPopupOwner): void {
  const read = readWorkPdfAnnotationPopup(ctx)
  state.open = read.open
  state.annId = read.annId
  state.epoch = read.epoch
  state.comment = read.comment
  state.meta = read.meta
  state.pageIndex = read.pageIndex
  state.generation = typeof ctx.generation === 'number' ? ctx.generation : null
  state.deletable = read.deletable
  state.quotable = read.quotable
  state.highlight = read.highlight
}

export function syncWorkPdfAnnotationPopup(ctx: AnnotationPopupOwner | null | undefined): boolean {
  if (!ctx || ctx.destroyed) return false
  const tabId = tabIdOf(ctx)
  if (!tabId || !(ctx.root instanceof HTMLElement)) return false
  if (typeof ctx.isCurrent === 'function' && typeof ctx.generation === 'number' && !ctx.isCurrent(ctx.generation)) {
    return false
  }
  const host = ensureHost(ctx)
  if (!host) return false
  owners.set(tabId, ctx)
  let session = sessions.get(tabId)
  if (!session || session.host !== host) {
    unmount(session)
    const state = reactive(emptyView())
    const created: PopupSession = { host, state, draft: '', saving: null }
    session = created
    sessions.set(tabId, session)
    render(
      h(WorkPdfAnnotationPopup, {
        state,
        tabId,
        anchor: () => {
          const owner = owners.get(tabId)
          return owner ? anchorFor(owner, state.annId) : null
        },
        boundary: () => {
          const owner = owners.get(tabId)
          return owner ? boundaryFor(owner) : null
        },
        dock: () => commentMargin(tabId).dock,
        onDraft: (text: string) => {
          created.draft = text
          if (sessions.get(tabId) === created) syncLeaveGuard(tabId)
        },
        onSave: (text: string, ticket: WorkPdfAnnotationPopupCapture) => {
          const owner = owners.get(tabId)
          if (!owner) return
          const save = intentSaveWorkPdfAnnotationComment(owner, text, ticket)
          if (!save) return
          const saving: Promise<void> = save.finally(() => {
            if (created.saving === saving) created.saving = null
          })
          created.saving = saving
        },
        onClose: (ticket: WorkPdfAnnotationPopupCapture) => {
          const owner = owners.get(tabId)
          if (owner) intentCloseWorkPdfAnnotationPopup(owner, ticket)
        },
        onMeaning: (meaning: NamedMeaning | null, ticket: WorkPdfAnnotationPopupCapture) => {
          const owner = owners.get(tabId)
          if (!owner) return
          void intentSetWorkPdfHighlightMeaning(owner, meaning, ticket).finally(() => {
            // A refused change leaves the box of the meaning that the highlight still has.
            if (sessions.get(tabId) === created) applyRead(created.state, owner)
          })
        },
        onDelete: (ticket: WorkPdfAnnotationPopupCapture) => {
          const owner = owners.get(tabId)
          if (owner) intentDeleteWorkPdfAnnotationPopup(owner, ticket)
        },
        onPassage: (ticket: WorkPdfAnnotationPopupCapture) => {
          const owner = owners.get(tabId)
          return owner ? intentQuoteWorkPdfAnnotationPopup(owner, ticket) : false
        },
      }),
      host,
    )
  }
  applyRead(session.state, ctx)
  commentMargin(tabId).editing = session.state.annId
  syncLeaveGuard(tabId)
  return true
}

/** `prksTabLeave` probe: an unsaved comment asks before it is discarded. */
export async function assessAnnotationCommentLeave(ctx: unknown): Promise<LeaveAssessResult> {
  if (!ctx || typeof ctx !== 'object') return null
  const tabId = tabIdOf(ctx as { tabId?: unknown })
  if (!tabId) return null
  // A comment counts as saved only once the durable queue holds it, and the
  // save in flight decides that.
  let saving: Promise<void> | null | undefined
  while (commentDirty(tabId) && (saving = sessions.get(tabId)?.saving)) await saving
  if (!commentDirty(tabId)) return null
  const blocked = { status: 'rejected-unsaved-edit', feature: ANNOTATION_COMMENT_FEATURE } as const
  const confirm = window.prksConfirmUnsavedRouteLeave
  if (typeof confirm !== 'function') return blocked
  const ok = await confirm({ message: t('work.annotations.discardBody') })
  return ok ? null : blocked
}

export function registerWorkPdfAnnotationPopupBridge(root: Window & typeof globalThis): void {
  const target = root as Window & {
    prksVueSyncWorkPdfAnnotationPopup?: (ctx: AnnotationPopupOwner) => boolean
    prksVueDismissWorkPdfAnnotationPopup?: (ctx?: { tabId?: unknown }) => void
    prksVueWorkPdfCommentUnsaved?: (ctx: AnnotationPopupOwner) => boolean
  }
  const leave = target as Window & { prksTabLeave?: { registerProbe?: (probe: LeaveProbe) => void } }
  leave.prksTabLeave?.registerProbe?.({
    id: ANNOTATION_COMMENT_FEATURE,
    order: ANNOTATION_COMMENT_LEAVE_ORDER,
    assess: assessAnnotationCommentLeave,
  })
  target.prksVueSyncWorkPdfAnnotationPopup = (ctx) => syncWorkPdfAnnotationPopup(ctx)
  target.prksVueWorkPdfCommentUnsaved = (ctx) => workPdfCommentUnsaved(ctx)
  target.prksVueDismissWorkPdfAnnotationPopup = (ctx) => dismissWorkPdfAnnotationPopup(ctx)
}

