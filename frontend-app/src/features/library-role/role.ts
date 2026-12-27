import { computed, shallowRef } from 'vue'
import { t } from '../../i18n'
import { pageLeaveGuard } from '../../lifecycle/page-leave-guard'
import { isDialogDirty, openEditDialog } from '../../modal/dialogs'
import { applyNotesRole, hasUnsavedNotes } from './notes-reading'

/** A change that left the queue because the account can only read the Library. */
export interface HeldChange {
  readonly op_id: string
  readonly held_for?: string
}

export const HELD_CHANGES_DIALOG_ID = 'held-changes-modal'

export const readOnly = shallowRef(false)
export const heldChanges = shallowRef<readonly HeldChange[]>([])
export const hasHeldChanges = computed(() => heldChanges.value.length > 0)

/** The held changes whose text the note fields no longer show. */
const released = new Set<string>()

export async function readHeldChanges(): Promise<void> {
  const rows = await window.prksSync?.store?.listRestored?.()
  heldChanges.value = Array.isArray(rows) ? (rows as HeldChange[]).filter((row) => row?.held_for === 'role') : []
  const held = new Set(heldChanges.value.map((change) => change.op_id))
  for (const id of released) if (!held.has(id)) released.delete(id)
}

interface Pane {
  readonly tabId?: unknown
  /** The tab is not on screen, and its page waits as it was. */
  readonly suspended?: boolean
  unmount?(reason: string): void
  endEdits?(): void
  readonly lastResolvedRoute?: { readonly canonicalHash?: string } | null
  getResource?(kind: string): unknown
}

/**
 * Every open pane follows the role: note editors, PDF tools, then the page
 * itself, without the changes that left the queue. A page with typed text that
 * was never saved stays as it is, because a new render would drop that text.
 * So does a form in a dialog; an untouched one closes.
 * The page of a tab that is not on screen loads again when the tab is chosen.
 */
async function applyToPanes(refresh: boolean): Promise<void> {
  const renders: unknown[] = []
  let unsaved = false
  if (refresh && readOnly.value) {
    // New Playlist can cover New File, which is then the open one.
    let open = openEditDialog()
    while (open && !isDialogDirty(open)) {
      window.closeModals?.()
      const under = openEditDialog()
      if (under === open) break
      open = under
    }
    unsaved = !!open
  }
  window.prksForEachLiveTabContext?.((pane) => {
    const ctx = pane as Pane
    const typed = pageLeaveGuard().unsaved(String(ctx.tabId ?? ''))
    if (refresh && ctx.suspended && !typed && !hasUnsavedNotes(ctx)) {
      ctx.unmount?.('role')
      return
    }
    applyNotesRole(ctx)
    const pdf = ctx.getResource?.('pdf')
    if (pdf) void window.prksApplyPdfAnnotationCapability?.(ctx, pdf)
    if (!refresh) return
    if (typed) {
      unsaved = true
      return
    }
    if (readOnly.value) ctx.endEdits?.()
    const hash = ctx.lastResolvedRoute?.canonicalHash
    if (hash && !ctx.suspended) renders.push(window.prksRenderTabRoute?.(ctx, hash, { leaveApproved: true, internalRefresh: true }))
  })
  if (unsaved && readOnly.value) void window.prksAlertMessage?.(t('libraryRole.unsaved.message'), t('libraryRole.unsaved.title'))
  await Promise.allSettled(renders)
}

/** A note field that still shows a change that left the queue takes the server's text. */
async function releaseNotes(): Promise<void> {
  const changes = heldChanges.value.filter((change) => !released.has(change.op_id))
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
  try {
    if (readOnly.value) await window.prksSync?.wake?.()
    await readHeldChanges()
    if (refresh) await releaseNotes()
    for (const change of heldChanges.value) released.add(change.op_id)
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

/** Enter still submits a form whose Save button the read-only rule hides. */
function holdHiddenSave(event: Event): void {
  if (!readOnly.value || !(event.target instanceof HTMLFormElement)) return
  const save = event.target.querySelector('button[type="submit"]')
  if (!save || save.checkVisibility?.() !== false) return
  event.preventDefault()
  event.stopImmediatePropagation()
}

export function registerLibraryRole(target: Window): void {
  const scope = target.prksBrowserScope
  if (!scope?.subscribe || !scope.resolve) return
  target.prksApplyNotesRole = applyNotesRole
  target.document.addEventListener('submit', holdHiddenSave, true)
  scope.subscribe((event) => {
    if (event?.type !== 'role') return
    // The lists that are open offer what the last role could do.
    readOnly.value = target.prksLibraryReadOnly?.() === true
    target.prksCloseCommandPalette?.()
    follow(true)
  })
  target.prksSync?.subscribe?.((event) => {
    const moved = (event as { roleHeld?: number; restored?: number; heldChanged?: boolean } | undefined) ?? {}
    if (moved.roleHeld) follow(true)
    else if (moved.restored || moved.heldChanged) void readHeldChanges().catch(() => undefined)
  })
  void scope.resolve().then(() => { follow(false) })
}
