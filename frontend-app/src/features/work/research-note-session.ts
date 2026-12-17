/**
 * Mounts the Research Notes pane shell into the owning Work tile.
 * EasyMDE, pickers, and the durable note API stay in works.js.
 */
import { h, render } from 'vue'
import type { NoteEditor } from './note-find'
import WorkResearchNotes from './WorkResearchNotes.vue'
import { forgetResearchNotesRecovery, openResearchNotesRecoveryReview, researchNotesRecoveryView } from './research-notes-recovery'

export interface WorkResearchNoteOwner {
  tabId?: unknown
  destroyed?: boolean
  root?: ParentNode | null
  ui?: object | null
  domId?: (localName: string) => string
  getResource?: (name: string) => unknown
  getEntity?: (type: string) => { id?: unknown } | null
}

interface MountedNotes {
  anchor: HTMLElement
  workId: string
  tabId: string
}

const mountedByTab = new Map<string, MountedNotes>()

function unmountRecord(record: MountedNotes | undefined): void {
  if (!record) return
  // Review belongs to the editor session it was opened for.
  forgetResearchNotesRecovery({ tabId: record.tabId })
  render(null, record.anchor)
}

export function dismissWorkResearchNotes(ctx?: { tabId?: unknown }): void {
  if (ctx && ctx.tabId != null && ctx.tabId !== '') {
    const tabId = String(ctx.tabId)
    const record = mountedByTab.get(tabId)
    mountedByTab.delete(tabId)
    unmountRecord(record)
    return
  }
  for (const record of mountedByTab.values()) unmountRecord(record)
  mountedByTab.clear()
}

export function presentWorkResearchNotes(
  ctx: WorkResearchNoteOwner,
  work: { id?: unknown },
  initialText: string,
): boolean {
  if (!ctx || ctx.destroyed || !ctx.ui || !ctx.root) return false
  const anchor = ctx.root.querySelector('[data-prks-role="work-research-notes-anchor"]')
  if (!(anchor instanceof HTMLElement)) return false
  const workId = String(work && work.id != null ? work.id : '')
  if (!workId) return false
  const live = ctx.getEntity ? ctx.getEntity('work') : null
  if (!live || String(live.id || '') !== workId) return false
  const tabId = String(ctx.tabId || '')
  const previous = mountedByTab.get(tabId)
  const sameMount = !!(
    previous &&
    previous.anchor === anchor &&
    previous.workId === workId &&
    previous.tabId === tabId
  )
  if (sameMount) return true
  /* Main and Secondary each keep a pane. Dismissing the other tile would
   * drop its EasyMDE host while that Work is still open. */
  if (previous) {
    mountedByTab.delete(tabId)
    unmountRecord(previous)
  }
  /* Vue render appends. The shell pane is already in the anchor so the tile
   * is usable before this module loads; leaving it would duplicate EasyMDE. */
  anchor.replaceChildren()
  const editorRegionId = typeof ctx.domId === 'function'
    ? ctx.domId('work-notes-editor-region')
    : 'work-notes-editor-region'
  render(
    h(WorkResearchNotes, {
      initialText: String(initialText == null ? '' : initialText),
      editorRegionId,
      currentEditor: () => {
        const session = ctx.getResource?.('workNotes') as { workId: string; editor: NoteEditor } | undefined
        return !ctx.destroyed && session?.workId === workId ? session.editor : null
      },
      recovery: researchNotesRecoveryView(ctx),
      onReviewRecovery: (opener: HTMLElement | null) => {
        openResearchNotesRecoveryReview(ctx, opener)
      },
    }),
    anchor,
  )
  mountedByTab.set(tabId, { anchor, workId, tabId })
  return true
}

/**
 * Classic works.js drops the pane when it tears down EasyMDE. Presentation is
 * imported directly by the Work-detail mount sequence.
 */
export function registerWorkResearchNotesBridge(root: Window & typeof globalThis): void {
  const target = root as Window & {
    prksVueDismissWorkResearchNotes?: (ctx?: { tabId?: unknown }) => void
  }
  target.prksVueDismissWorkResearchNotes = (ctx) => dismissWorkResearchNotes(ctx)
}

export function resetWorkResearchNotesForTests(): void {
  dismissWorkResearchNotes()
}
