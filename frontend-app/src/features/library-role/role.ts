import { computed, shallowRef } from 'vue'
import { applyNotesRole } from './notes-reading'

/** A change that left the queue because the account can only read the Library. */
export interface HeldChange {
  readonly op_id: string
  readonly held_for?: string
}

export const HELD_CHANGES_DIALOG_ID = 'held-changes-modal'

export const readOnly = shallowRef(false)
export const heldChanges = shallowRef<readonly HeldChange[]>([])
export const hasHeldChanges = computed(() => heldChanges.value.length > 0)

export async function readHeldChanges(): Promise<void> {
  const rows = await window.prksSync?.store?.listRestored?.()
  heldChanges.value = Array.isArray(rows) ? (rows as HeldChange[]).filter((row) => row?.held_for === 'role') : []
}

interface Pane {
  readonly lastResolvedRoute?: { readonly canonicalHash?: string } | null
  getResource?(kind: string): unknown
}

/** Every open pane follows the role: note editors, PDF tools, then the page itself, without the changes that left the queue. */
async function applyToPanes(refresh: boolean): Promise<void> {
  const renders: unknown[] = []
  window.prksForEachMountedTabContext?.((pane) => {
    const ctx = pane as Pane
    applyNotesRole(ctx)
    const pdf = ctx.getResource?.('pdf')
    if (pdf) void window.prksApplyPdfAnnotationCapability?.(ctx, pdf)
    const hash = ctx.lastResolvedRoute?.canonicalHash
    if (refresh && hash) renders.push(window.prksRenderTabRoute?.(ctx, hash, { leaveApproved: true, internalRefresh: true }))
  })
  await Promise.allSettled(renders)
}

/** A note field that still shows a change that left the queue takes the server's text. */
async function releaseNotes(changes: readonly HeldChange[]): Promise<void> {
  for (const change of changes) {
    window.prksResearchNotesConflictDiscarded?.(change)
    window.prksWorkPrivateNoteConflictDiscarded?.(change)
  }
  if (changes.length) await window.prksRefreshPendingWorkNotes?.()
}

/** Asked once per page: "Not now" leaves the button in the top bar. */
let asked = false

function askToSend(): void {
  if (asked || readOnly.value || !hasHeldChanges.value || window.prksAnyModalOpen?.()) return
  asked = true
  window.openModal?.(HELD_CHANGES_DIALOG_ID)
}

async function followOnce(refresh: boolean): Promise<void> {
  readOnly.value = window.prksLibraryReadOnly?.() === true
  const known = new Set(heldChanges.value.map((change) => change.op_id))
  try {
    if (readOnly.value) await window.prksSync?.wake?.()
    await readHeldChanges()
    if (refresh) await releaseNotes(heldChanges.value.filter((change) => !known.has(change.op_id)))
  } catch {
    // An unreadable store holds nothing to show.
  }
  const applied = applyToPanes(refresh)
  askToSend()
  await applied
}

/** One at a time: a page that renders again would keep the note text that the next step releases. */
let turn: Promise<void> = Promise.resolve()

function follow(refresh: boolean): void {
  turn = turn.then(() => followOnce(refresh))
}

export function registerLibraryRole(target: Window): void {
  const scope = target.prksBrowserScope
  if (!scope?.subscribe || !scope.resolve) return
  target.prksApplyNotesRole = applyNotesRole
  scope.subscribe((event) => {
    if (event?.type === 'role') follow(true)
  })
  target.prksSync?.subscribe?.((event) => {
    const moved = (event as { roleHeld?: number; restored?: number } | undefined) ?? {}
    if (moved.roleHeld) follow(true)
    else if (moved.restored) void readHeldChanges().catch(() => undefined)
  })
  void scope.resolve().then(() => { follow(false) })
}
