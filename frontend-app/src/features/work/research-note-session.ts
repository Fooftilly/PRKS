/**
 * Mounts the Research Notes pane shell into the owning Work tile.
 * The editor, pickers, and the durable note API stay in works.js.
 */
import { h, nextTick, render, shallowReactive } from 'vue'
import type { NoteEditor } from '../../note-editor/types'
import WorkResearchNotes from './WorkResearchNotes.vue'
import type { PdfChapter } from '../note-templates/templates'
import { forgetResearchNotesRecovery, openResearchNotesRecoveryReview, researchNotesRecoveryView } from './research-notes-recovery'

/** What the templates of one pane need from its record and its PDF. */
export interface NoteTemplateSource {
  readonly id: string
  record(): Record<string, unknown>
  chapters(): Promise<PdfChapter[]>
  mayWrite(editor: NoteEditor): boolean
}

export interface WorkResearchNoteOwner {
  tabId?: unknown
  destroyed?: boolean
  root?: ParentNode | null
  ui?: object | null
  domId?: (localName: string) => string
  getResource?: (name: string) => unknown
  getEntity?: (type: string) => { id?: unknown } | null
  registerCleanup?: (fn: () => void) => void
}

/** The editor takes text only in `ready`. `failed` shows the note for reading. */
export interface NotesOpeningState {
  phase: 'opening' | 'ready' | 'failed'
  text: string
  retry: (() => void) | null
  editor?: NoteEditor | null
}

interface MountedNotes {
  anchor: HTMLElement
  opening: NotesOpeningState
  workId: string
  tabId: string
}

const mountedByTab = new Map<string, MountedNotes>()

function classic(name: string): ((...args: unknown[]) => unknown) | null {
  const fn = (globalThis as Record<string, unknown>)[name]
  return typeof fn === 'function' ? fn as (...args: unknown[]) => unknown : null
}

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
): boolean {
  if (!ctx || ctx.destroyed || !ctx.ui || !ctx.root) return false
  const anchor = ctx.root.querySelector('[data-prks-role="work-research-notes-anchor"]')
  if (!(anchor instanceof HTMLElement)) return false
  const workId = String(work && work.id != null ? work.id : '')
  if (!workId) return false
  const live = ctx.getEntity?.('work') || ctx.getEntity?.('note')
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
   * drop its editor while that Work is still open. */
  if (previous) {
    mountedByTab.delete(tabId)
    unmountRecord(previous)
  }
  const editorRegionId = typeof ctx.domId === 'function'
    ? ctx.domId('work-notes-editor-region')
    : 'work-notes-editor-region'
  const opening = shallowReactive<NotesOpeningState>({ phase: 'opening', text: '', retry: null })
  const templates: NoteTemplateSource = {
    id: workId,
    record: () => (ctx.getEntity?.('work') || ctx.getEntity?.('note') || {}) as Record<string, unknown>,
    chapters: async () => (await classic('prksWorkPdfChapters')?.(ctx) as PdfChapter[] | undefined) ?? [],
    mayWrite: (editor) => !ctx.destroyed && classic('prksWorkNotesMutationAllowed')?.(ctx, editor.codemirror) === true,
  }
  render(
    h(WorkResearchNotes, {
      opening,
      templates,
      tabId,
      editorRegionId,
      freeNote: !ctx.getEntity?.('work'),
      currentEditor: () => {
        const session = ctx.getResource?.('workNotes') as { workId: string; editor: NoteEditor } | undefined
        return !ctx.destroyed && session?.workId === workId ? session.editor : null
      },
      noteForDocument: () => (ctx.destroyed ? null : window.prksNoteForDocument?.(ctx) ?? null),
      recovery: researchNotesRecoveryView(ctx),
      onReviewRecovery: (opener: HTMLElement | null) => {
        openResearchNotesRecoveryReview(ctx, opener)
      },
    }),
    anchor,
  )
  const mounted: MountedNotes = { anchor, opening, workId, tabId }
  mountedByTab.set(tabId, mounted)
  // Until the editor exists, no other resource of the tab takes the pane down.
  ctx.registerCleanup?.(() => {
    if (mountedByTab.get(tabId) !== mounted) return
    mountedByTab.delete(tabId)
    unmountRecord(mounted)
  })
  return true
}

function noteField(mounted: MountedNotes): HTMLTextAreaElement | null {
  return mounted.anchor.querySelector('[data-prks-role="research-notes-editor"]')
}

/**
 * Hands the pane's text field to `start`, which builds the editor on it.
 * False when the pane was replaced or dismissed in the meantime.
 */
export async function readyWorkResearchNotes(
  ctx: WorkResearchNoteOwner,
  text: string,
  start: () => void,
): Promise<boolean> {
  const tabId = String(ctx.tabId || '')
  const mounted = mountedByTab.get(tabId)
  if (!mounted) return false
  const field = noteField(mounted)
  const waiting = !!field && document.activeElement === field
  mounted.opening.phase = 'ready'
  // The editor measures its place, so the opening view has to be gone first.
  await nextTick()
  if (mountedByTab.get(tabId) !== mounted) return false
  if (field) field.value = text
  start()
  const session = ctx.getResource?.('workNotes') as { editor: NoteEditor } | undefined
  mounted.opening.editor = session?.editor ?? null
  if (waiting) session?.editor.codemirror.focus()
  return true
}

export function failWorkResearchNotes(ctx: WorkResearchNoteOwner, text: string, retry: () => void): void {
  const mounted = mountedByTab.get(String(ctx.tabId || ''))
  if (!mounted) return
  const again = () => {
    Object.assign(mounted.opening, { phase: 'opening', text: '', retry: null })
    void nextTick(() => {
      noteField(mounted)?.focus()
      retry()
    })
  }
  Object.assign(mounted.opening, { phase: 'failed', text, retry: again, editor: null })
}

/**
 * Classic works.js drops the pane when it tears down the editor. Presentation is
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
