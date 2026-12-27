/**
 * Keeps the notes of an open Work on the newest saved text (#2241). A note
 * without own changes takes the server's body and revision together. A note
 * with typing, a save on its way or a queued save keeps its base, so its save
 * conflicts instead of replacing text that this window never showed.
 */
const POLL_MS = 30_000
const TICK_MS = 10_000
/** A check that a key or a click starts waits this long after the last one. */
const PAUSE_MS = 5_000

const KINDS = ['work-research-note', 'work-private-note'] as const
type NoteKind = typeof KINDS[number]

interface NoteOwner {
  mounted?: boolean
  destroyed?: boolean
  generation?: number
  root?: Node | null
  getEntity?: (type: string) => { id?: unknown } | null
  getResource?: (name: string) => unknown
}

interface NoteBase { value: string; revision: number }

interface NoteGlobals {
  prksForEachLiveTabContext?: (visit: (ctx: NoteOwner) => void) => void
  prksOfflineRuntimeState?: () => string
  prksOfflineRuntimeSubscribe?: (listener: (state: string) => void) => () => void
  prksRequest?: (url: string, init: RequestInit, policy: { priority: string }) => Promise<Response>
  prksRefreshPendingWorkNotes?: () => Promise<unknown>
  prksPendingWorkNoteRows?: (workId: string, kind: NoteKind) => unknown[]
  prksWorkNoteObserved?: (ctx: NoteOwner, kind: NoteKind) => NoteBase | null
  prksTakeNewerResearchNote?: (ctx: NoteOwner, workId: string, base: NoteBase) => void
  prksTakeNewerReminders?: (ctx: NoteOwner, workId: string, base: NoteBase) => void
}

type FreshnessWindow = Window & NoteGlobals & Pick<Window, 'prksSync'>

interface NotesState { research_note_revision?: unknown; private_note_revision?: unknown }

export interface NotesFreshness {
  check: (ctx: NoteOwner) => Promise<void>
  stop: () => void
}

export function watchNotesFreshness(target: Window): NotesFreshness {
  const root = target as FreshnessWindow
  const doc = root.document
  const checkedAt = new WeakMap<NoteOwner, number>()
  const running = new WeakMap<NoteOwner, { again: boolean }>()

  const openWork = (ctx: NoteOwner): string => {
    if (!ctx.mounted || ctx.destroyed) return ''
    return String(ctx.getEntity?.('work')?.id ?? '')
  }

  async function readState(workId: string): Promise<NotesState | null> {
    try {
      const response = await root.prksRequest?.(
        `/api/works/${encodeURIComponent(workId)}/notes-state`, {}, { priority: 'background' },
      )
      return response?.ok ? await response.json() as NotesState : null
    } catch {
      return null
    }
  }

  async function compare(ctx: NoteOwner, workId: string): Promise<void> {
    const generation = ctx.generation
    checkedAt.set(ctx, Date.now())
    const state = await readState(workId)
    if (!state) return
    await root.prksRefreshPendingWorkNotes?.()
    if (ctx.generation !== generation || openWork(ctx) !== workId) return
    for (const kind of KINDS) {
      const research = kind === 'work-research-note'
      const revision = research ? state.research_note_revision : state.private_note_revision
      const base = root.prksWorkNoteObserved?.(ctx, kind)
      if (!base || typeof revision !== 'number' || revision <= base.revision) continue
      if (root.prksPendingWorkNoteRows?.(workId, kind).length !== 0) continue
      if (research) root.prksTakeNewerResearchNote?.(ctx, workId, base)
      else root.prksTakeNewerReminders?.(ctx, workId, base)
    }
  }

  async function check(ctx: NoteOwner): Promise<void> {
    const workId = openWork(ctx)
    if (!workId || doc.visibilityState === 'hidden' || root.prksOfflineRuntimeState?.() !== 'online') return
    const current = running.get(ctx)
    if (current) {
      current.again = true
      return
    }
    const run = { again: false }
    running.set(ctx, run)
    try {
      await compare(ctx, workId)
    } finally {
      running.delete(ctx)
    }
    if (run.again) await check(ctx)
  }

  /** Checks each open Work whose last check is at least `age` old. */
  function checkOpen(age: number, wanted: (ctx: NoteOwner) => boolean = () => true): void {
    root.prksForEachLiveTabContext?.((ctx) => {
      if (Date.now() - (checkedAt.get(ctx) ?? 0) >= age && wanted(ctx)) void check(ctx)
    })
  }

  const onLook = (): void => checkOpen(0)
  const onUse = (event: Event): void => {
    const at = event.target
    if (!(at instanceof Element) || !at.closest('.work-notes-pane, [data-prks-role="work-private-notes-anchor"]')) return
    const inPanel = !at.closest('.work-notes-pane')
    checkOpen(PAUSE_MS, (ctx) => {
      const notes = ctx.getResource?.('workNotes') as { drafting?: boolean } | null | undefined
      return !notes?.drafting && (inPanel || !!ctx.root?.contains(at))
    })
  }
  const use = ['pointerdown', 'focusin', 'keydown'] as const

  root.addEventListener('focus', onLook)
  doc.addEventListener('visibilitychange', onLook)
  for (const name of use) doc.addEventListener(name, onUse, true)
  const timer = root.setInterval(() => checkOpen(POLL_MS), TICK_MS)
  const stopOnline = root.prksOfflineRuntimeSubscribe?.((state) => {
    if (state === 'online') onLook()
  })
  const stopSync = root.prksSync?.subscribe?.((event) => {
    // Another window of this browser saved a note.
    const relayed = (event as { relayed?: { op?: { entity_id?: unknown; operation?: unknown } } } | undefined)?.relayed
    const op = relayed?.op
    if (!op || !['SET_WORK_RESEARCH_NOTE', 'SET_WORK_PRIVATE_NOTE'].includes(String(op.operation))) return
    checkOpen(0, (ctx) => openWork(ctx) === op.entity_id)
  })

  return {
    check,
    stop() {
      root.removeEventListener('focus', onLook)
      doc.removeEventListener('visibilitychange', onLook)
      for (const name of use) doc.removeEventListener(name, onUse, true)
      root.clearInterval(timer)
      stopOnline?.()
      stopSync?.()
    },
  }
}
