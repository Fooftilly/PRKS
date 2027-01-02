/**
 * Starts the notes editor in a pane that shows the note body of a Work or a
 * free Note. The pane is painted already; this order is the same for both:
 * suggestion lists, pending changes, edit base, recovery, then the editor.
 */
import {
  failWorkResearchNotes,
  presentWorkResearchNotes,
  readyWorkResearchNotes,
  type WorkResearchNoteOwner,
} from './research-note-session'

type Classic = (...args: unknown[]) => unknown

function classic(name: string): Classic | null {
  const fn = (globalThis as Record<string, unknown>)[name]
  return typeof fn === 'function' ? (fn as Classic) : null
}

export interface NotesEditorOwner extends WorkResearchNoteOwner {
  setResource?: (name: string, value: unknown) => unknown
  setTimer?: (name: string, timerId: ReturnType<typeof setTimeout>) => unknown
  clearTimer?: (name: string) => void
  timers?: { get: (name: string) => unknown }
}

export interface NotesEditorStart {
  ctx: NotesEditorOwner
  /** The Work, or a free Note in the shape of one. */
  record: Record<string, unknown>
  /** Captured when the page paint began: a later pane rejects the editor. */
  ticket: unknown
  signal?: AbortSignal
  isCurrent: () => boolean
  /** The server has no row of the record yet, so its text starts at revision 0. */
  pendingCreate?: boolean
  /** Restores other text of the page on the same base. It does not hold up the editor. */
  restoreMore?: () => unknown
  /** The pane was painted again after a failed start. */
  onRepaint?: () => void
  /** The editor stands in the pane and takes text. */
  onReady?: () => void
}

export function startNotesEditor(start: NotesEditorStart): void {
  const { ctx, record, isCurrent, signal } = start
  const set = (name: string, value: unknown) => { ctx.setResource?.(name, value) }
  const text = () => String(classic('prksResearchNotesTextForWork')?.(record.id, record.text_content, ctx, record.research_note_revision) || '')

  /** Reads one suggestion list. False when the pane moved on. */
  const readList = async (read: () => unknown, keep: (rows: unknown) => void, failed?: () => void): Promise<boolean> => {
    try {
      const rows = await read()
      if (!isCurrent()) return false
      keep(rows)
    } catch {
      if (!isCurrent()) return false
      failed?.()
    }
    return true
  }

  const readNotes = () => readList(
    () => window.prksNoteRecords?.list() ?? [],
    (rows) => {
      const notes = rows as { id: string; title: string }[]
      set('wikiNoteNames', new Map(notes.map((note) => [note.id, note.title])))
      set('wikiNoteList', classic('prksBuildWikiAutocompleteNoteList')?.(notes) ?? [])
    },
  )

  /** A Note renamed in another pane has its new name in the links of this one. */
  const followNotes = (): void => {
    const stop = window.prksNoteRecords?.onChange(() => {
      if (!isCurrent()) stop?.()
      else void readNotes().then((read) => { if (read) classic('prksRepaintNoteNames')?.(ctx) })
    })
    signal?.addEventListener('abort', () => stop?.(), { once: true })
  }

  const readSuggestions = async (): Promise<boolean> =>
    await readList(
      () => classic('fetchWorks')?.({ signal }) ?? [],
      (works) => {
        const map = classic('prksBuildWikiWorkMap')
        const list = classic('prksBuildWikiAutocompleteWorkList')
        if (!map || !list) return
        set('wikiWorkMap', map(works))
        set('wikiWorkList', list(works))
      },
      () => set('wikiWorkList', []),
    ) &&
    // Without the People list, a name that no file has stays unresolved.
    await readList(
      () => classic('prksOfflinePeopleFetch')?.(signal, { preferCacheWhenOffline: true }) ?? null,
      (read) => {
        const value = (read as { value?: unknown } | null)?.value
        const people = Array.isArray(value) ? value : []
        const map = classic('prksBuildWikiPersonMap')
        const list = classic('prksBuildWikiAutocompletePersonList')
        if (!map || !list) return
        set('wikiPersonMap', map(people))
        set('wikiPersonList', list(people))
      },
    ) &&
    await readNotes() &&
    await readList(
      () => classic('fetchConcepts')?.({ signal }) ?? [],
      (concepts) => set('conceptHintList', concepts),
      () => set('conceptHintList', []),
    ) &&
    await readList(
      () => classic('fetchArguments')?.(undefined, { signal }) ?? [],
      (rows) => set('argumentHintList', rows),
      () => set('argumentHintList', []),
    )

  const open = async (): Promise<void> => {
    if (!(await readSuggestions())) return
    await classic('prksRefreshPendingWorkNotes')?.()
    if (!isCurrent()) return
    const canonical = ctx.getResource?.('workNotesCanonical')
    await classic('prksEnsureWorkNotesBase')?.(ctx, canonical || record, { pendingCreate: start.pendingCreate === true })
    if (!isCurrent()) return
    /* Browser-local recovery (#466): restore this pane's own unsaved text
     * from before a reload, only where that cannot overwrite anything. */
    await classic('prksRestoreResearchNotesRecovery')?.(ctx, record)
    if (!isCurrent()) return
    void Promise.resolve(start.restoreMore?.()).catch(() => undefined)
    if (!(await readyWorkResearchNotes(ctx, text(), () => {
      classic('prksStartNotesEditor')?.(ctx, record, start.ticket)
    }))) return
    start.onReady?.()
    followNotes()
    classic('prksRepaintPdfAnnotationSyncStatus')?.(ctx)
  }

  const run = async (): Promise<void> => {
    if (!isCurrent()) return
    try {
      await open()
    } catch (error) {
      if (!isCurrent()) return
      console.error('Research Notes editor did not start', error)
      // A half-built editor could take text that nothing saves.
      classic('prksDestroyWorkNotesEditor')?.(ctx)
      presentWorkResearchNotes(ctx, record)
      start.onRepaint?.()
      classic('prksRepaintPdfAnnotationSyncStatus')?.(ctx)
      failWorkResearchNotes(ctx, text(), run)
    }
  }

  const timer = globalThis.setTimeout(() => {
    if (ctx.timers?.get('workDeferredSetup') === timer) ctx.clearTimer?.('workDeferredSetup')
    void run()
  }, 200)
  ctx.setTimer?.('workDeferredSetup', timer)
}
