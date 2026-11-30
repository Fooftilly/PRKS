/**
 * Generated event orders for the Folder Reminders editor (#1517). The real
 * `ui.js` Reminders session and field, `folder-state.js` and the
 * editor-recovery runtime run against the Folder field queue double and a
 * fake IndexedDB. The Folder family shares the Work family's session code,
 * but saves the `private_notes` Folder field against its pinned edit base.
 *
 * Two tables below are the contract: STATUS_CLAIMS says what each status text
 * claims and the evidence that claim needs, and EVENTS says when each event
 * may happen and what it does to the user's intent. Every order checks both
 * after every step, and checks convergence when it ends. A claim with a `gap`
 * names an open defect: generated orders accept what master shows, and the
 * defect's own sequence, a `knownDefect`, does not and MUST fail exactly that way.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import ownerResourceSource from '../../../../frontend/js/owner-resource.js?raw'
import tabContextSource from '../../../../frontend/js/tab-context.js?raw'
import pythonTextSource from '../../../../frontend/js/python-text.js?raw'
import folderStateSource from '../../../../frontend/js/folder-state.js?raw'
import uiSource from '../../../../frontend/js/ui.js?raw'
import workNotesStateClassic from '../../../../frontend/js/work-notes-state.js?raw'
import syncReconcileSource from '../../../../frontend/js/sync-reconcile.js?raw'
import workNoteRecoverySource from '../../../../frontend/js/work-note-recovery.js?raw'
import { TEST_NAMES, createFakeBrowser } from '../../lifecycle/editor-recovery/test-support/fake-env'
import { createFakeIdb, settle } from '../../lifecycle/editor-recovery/test-support/fake-idb'
import { memoryStorage, startRecoveryPage, type RecoveryPage } from '../work/test-support/work-note-harness'
import { createFolderQueue, type FolderRow, type FolderServer } from './test-support/folder-note-queue'

const workNotesStateSource = syncReconcileSource + '\n' + workNotesStateClassic

type Session = {
  folderId: string
  draftText: string
  state: string
  dirty: boolean
  promise: Promise<unknown> | null
  recovery: { flush(): Promise<void> } | null
}

type Editor = {
  entityId: string
  _prksBusyRetryStop?: (() => void) | null
  timerKey: string
  dirty: boolean
  textarea: HTMLTextAreaElement
  statusEl: HTMLElement | null
}

type Ctx = {
  tabId: string
  generation: number
  destroyed: boolean
  ui: {
    folderPrivateNoteSession: Session | null
    folderPrivateNotesRecovery?: { candidates?: unknown[] } | null
    rightPanelTab: string
  }
  timers: Map<string, unknown>
  setTimer: (name: string, tid: unknown) => void
  clearTimer: (name: string) => void
  setEntity: (type: string, value: unknown) => void
  getResource: (name: string) => unknown
  beginRoute: (route: { name: string; params: { folderId: string } }) => number
}

type W = Record<string, unknown> & {
  eval: (code: string) => void
  prksWorkspaceSnapshot: () => { focusedTabId: string; mainTabId: string }
  prksMountTabContext: (tabId: string, host: HTMLElement) => void
  prksGetTabContext: (tabId: string) => Ctx
  prksDestroyAllTabContexts: () => void
  initPrksPrivateNotesEditor: (entityType: string, entityId: string, owner: Ctx) => void
  prksFlushPendingPrivateNotes: (owner: Ctx) => void
  prksEnqueuePrivateNotesSave: (editor: Editor) => Promise<unknown> | null
  prksResetPrivateNoteDraftsForTest: () => void
  prksRememberFolderNotesCanonical: (ctx: Ctx, folder: Folder, source: string) => void
  prksEnsureFolderNotesBase: (ctx: Ctx, folder: Folder) => Promise<unknown>
  prksRefreshPendingFolderNotes: () => Promise<unknown>
  prksBindFolderPrivateNotesSync: (ctx: Ctx) => void
  prksRestoreFolderPrivateNoteRecovery: (ctx: Ctx, folder: Folder) => Promise<unknown>
}
const win = window as unknown as W

type Folder = { id: string; title: string; private_notes: string }

const FOLDER = 'F-A'
const OTHER_FOLDER = 'F-B'
const SAVED = 'Saved reminder.'

/* ---- the world: server, queue, reads, page and field ---- */

const folders: FolderServer = {}
const sync = createFolderQueue(folders)
/** The Folder's Reminders as the server holds them. */
const server = {
  get text() { return folders[FOLDER]!.private_notes },
  get revision() { return folders[FOLDER]!.revision },
}
const browser = createFakeBrowser()
let idb = createFakeIdb()
let session = browser.sessionStorageWith({ [TEST_NAMES.runtimeSessionKey]: 'r-' + 'a'.repeat(32) })
let local = memoryStorage()
let page: RecoveryPage | null = null
let pageSeq = 0
let revision = 5

/* A Folder read answers when a `read` event lets it, with what the server
 * held when the read started. Reads while a Folder opens answer at once. */
type HeldRead = { answer: unknown; resolve: (value: unknown) => void; page: number }
let heldReads: HeldRead[] = []
let opening = false

function folder(id: string): Folder {
  return { id, title: 'Folder ' + id, private_notes: folders[id]?.private_notes ?? '' }
}

function stateOf(id: string) {
  return {
    folder_id: id,
    fields: {
      title: { revision: 0 }, description: { revision: 0 },
      private_notes: { revision: folders[id]?.revision ?? 0 }, parent_id: { revision: 0 },
    },
  }
}

let clock = 0

function readAnswer(kind: string, id: string) {
  return { value: kind === 'folder-state' ? stateOf(id) : folder(id), source: 'server', cachedAt: ++clock }
}

function startPage() {
  page = startRecoveryPage({ browser, name: 'page-' + ++pageSeq, idb, session, local, withoutLocks: false })
}

let ctx: Ctx | null = null

/** A field was bound again on unsaved text since the last edit: what #1583 strands. */
let rebound = false

/** The last mid-write unload went while a recovery transaction was open. */
let openWrite = false

/* The save debounce and the busy retry's timer fire only through the
 * `autosave` and `retry` events, so a generated order is replayable. */
function holdEditorTimers(owner: Ctx) {
  const setTimer = owner.setTimer.bind(owner)
  owner.setTimer = (name, tid) => {
    setTimer(name, tid)
    if (name.startsWith('privateNotesDebounce:') || name.startsWith('privateNotesBusyRetry:')) {
      clearTimeout(tid as ReturnType<typeof setTimeout>)
    }
  }
}

/** The right panel shows Folder `id`'s Reminders card for the pane. */
function bindField(owner: Ctx, id: string) {
  const panel = document.getElementById('panel-content')!
  panel.dataset.prksOwnerTabId = owner.tabId
  panel.dataset.prksOwnerGeneration = String(owner.generation)
  const ta = document.createElement('textarea')
  ta.id = 'prks-private-notes-folder-' + id
  ta.value = folder(id).private_notes
  const status = document.createElement('p')
  status.id = 'prks-private-notes-status-folder-' + id
  panel.replaceChildren(ta, status)
  win.initPrksPrivateNotesEditor('folder', id, owner)
}

/** Opens Folder F-A in a pane as the Folder route does: entity, base, card, then restore. */
async function openFolder(): Promise<Ctx> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  win.prksMountTabContext('tab-1', host)
  const owner = win.prksGetTabContext('tab-1')
  holdEditorTimers(owner)
  await routeTo(owner, FOLDER)
  return owner
}

async function routeTo(owner: Ctx, id: string) {
  opening = true
  try {
    owner.beginRoute({ name: 'folder', params: { folderId: id } })
    owner.setEntity('folder', folder(id))
    owner.ui.rightPanelTab = 'details'
    await page!.rt.start()
    await win.prksRefreshPendingFolderNotes()
    win.prksRememberFolderNotesCanonical(owner, folder(id), 'server')
    await win.prksEnsureFolderNotesBase(owner, folder(id))
    bindField(owner, id)
    win.prksBindFolderPrivateNotesSync(owner)
    if (id === FOLDER) await win.prksRestoreFolderPrivateNoteRecovery(owner, folder(id))
    if (id === FOLDER) rebound = unsavedSession()
  } finally {
    opening = false
  }
}

function liveEditor(): Editor | null {
  if (!ctx || ctx.destroyed) return null
  const editor = ctx.getResource('privateNotesEditor') as Editor | null
  return editor && editor.entityId === FOLDER && editor.textarea.isConnected ? editor : null
}

/** The session holds text no durable row holds yet, as `prksPrivateNoteUnsaved` reads it. */
function unsavedSession(): boolean {
  const s = liveSession()
  return !!s && (s.dirty || !!s.promise || ['drafting', 'saving', 'error'].includes(s.state))
}

function liveSession(): Session | null {
  const s = ctx && !ctx.destroyed ? ctx.ui.folderPrivateNoteSession : null
  return s && s.folderId === FOLDER ? s : null
}

/**
 * How the newest recovery write stands when the page goes: committed, still
 * in flight, or already refused by IndexedDB. Only the page's own pagehide
 * may save what did not commit.
 */
type Commit = 'settled' | 'in-flight' | 'fails'

async function unload(w: World, newTab: boolean, commit: Commit = 'settled') {
  if (commit === 'settled') {
    await settle()
  } else {
    const recovery = liveSession()?.recovery
    if (commit === 'fails') {
      // The refusal has arrived before the page goes.
      idb.failCommits = 1000
      await recovery?.flush()
    } else {
      // The page goes while the write's transaction is open, not before it exists.
      const before = idb.log.length
      void recovery?.flush()
      for (let i = 0; i < 400 && !idb.log.slice(before).some((tx) => tx.mode === 'readwrite'); i++) await Promise.resolve()
      openWrite = idb.log.slice(before).some((tx) => tx.mode === 'readwrite')
    }
  }
  page!.window.dispatchEvent(new Event('pagehide'))
  page!.rt.dispose()
  page!.locks.releaseAll()
  resetPage()
  heldReads = heldReads.filter((read) => read.page !== pageSeq)
  await settle()
  idb.failCommits = 0
  if (newTab) session = browser.sessionStorageWith()
  startPage()
  ctx = await openFolder()
  /* Restore is automatic only when it cannot overwrite anything. Otherwise
   * the newest edit waits in Review, and the field shows the queued body. */
  const shown = liveEditor()?.textarea.value
  if (shown !== undefined && shown !== w.typed && (await reviewBodies()).includes(w.typed)) {
    const queued = liveRows().at(-1)?.payload.value ?? server.text
    expect(shown, `${w.trace.join(' ')}: with the newest edit in Review, the field shows the queued body`).toBe(queued)
    w.review.push(w.typed)
    w.typed = shown
  }
}

function resetPage() {
  win.prksResetPrivateNoteDraftsForTest()
  win.prksDestroyAllTabContexts()
  document.body.innerHTML = '<div id="right-panel"><div class="tabs"></div><div id="panel-content"></div></div>'
}

async function reviewBodies(): Promise<string[]> {
  const candidates = (ctx?.ui.folderPrivateNotesRecovery?.candidates ?? []) as Array<{ draftId: string }>
  const bodies = await Promise.all(candidates.map((c) => page!.rt.store.getBody(c.draftId)))
  return bodies.map((row) => (row ? row.body : null)).filter((body): body is string => body !== null)
}

async function recoveryBodies(): Promise<string[]> {
  const records = (await page!.rt.store.listAll()).filter((r) => r.status !== 'discarded')
  const bodies = await Promise.all(records.map((r) => page!.rt.store.getBody(r.draftId)))
  return bodies.map((row) => (row ? row.body : null)).filter((body): body is string => body !== null)
}

/* ---- the model: what the user typed, and what may be claimed ---- */

type World = {
  /** The newest text the user typed: the intent no step may lose. */
  typed: string
  /** A row reached `conflict`: convergence then needs the user. */
  conflicted: boolean
  /** Edits a reload left in Review: kept for the user, never dropped. */
  review: string[]
  trace: EventName[]
  /** Open defects this order checks without their gap allowance. */
  strict: Set<string>
  words: number
}

type Observed = {
  field: string | null
  server: string
  rows: FolderRow[]
  status: string
  /** The session holds text not yet handed to a save, or kept after a refusal. */
  dirty: boolean
  /** A save started and has not answered. */
  saving: boolean
}

type Claim = {
  claim: string
  holds: (o: Observed) => boolean
  /** An open defect: what master shows instead. Generated orders accept it; its own sequence does not. */
  gap?: { issue: string; shows: (o: Observed) => boolean }
}

const REFUSED = '#1582'
/** The same defect's second symptom, checked on its own. */
const REFUSED_STORED = REFUSED + ' stored text'

const carried = (o: Observed) => o.rows.some((r) => r.status === 'pending' && r.payload.value === o.field)

/**
 * Status table. Each status the field may show, the claim it makes, and the
 * evidence the claim needs. A status not in this table fails the order.
 */
const STATUS_CLAIMS: Record<string, Claim> = {
  '': { claim: 'nothing', holds: () => true },
  // A retry behind another pane's row keeps its status while it sends again.
  'Drafting…': { claim: 'an edit is not saved yet', holds: (o) => o.dirty || o.saving },
  'Saving…': { claim: 'a save has started', holds: (o) => o.saving },
  'Restored unsaved changes': { claim: 'recovered text is shown, not saved', holds: (o) => o.field !== null },
  'Saved': {
    claim: 'the server holds the shown text, or a queued row will send it',
    holds: (o) => o.field === o.server || carried(o),
    // Nothing tells the field when its queued row conflicts.
    gap: { issue: REFUSED, shows: (o) => o.rows.some((r) => r.status === 'conflict' && r.payload.value === o.field) },
  },
  'Still syncing — wait or resolve the conflict in Diagnostics': {
    claim: 'the shown text waits behind an earlier save, unsaved or retrying',
    holds: (o) => o.dirty || o.saving,
  },
  'Could not save': { claim: 'the shown text is not stored', holds: (o) => !carried(o) },
  'Reminders changed elsewhere — copy your text, then reopen this folder': {
    claim: 'the shown text is not saved', holds: (o) => o.field !== o.server && !carried(o),
    // A refused row of this pane blocks the save of any later text, even the stored one.
    gap: { issue: REFUSED_STORED, shows: (o) => o.rows.some((r) => r.status === 'conflict') },
  },
}

function liveRows(): FolderRow[] {
  return sync.rows().filter((r) => r.entity_id === FOLDER && r.payload.field === 'private_notes')
}

function oldestRow(match: (r: FolderRow) => boolean): FolderRow | undefined {
  return liveRows().find(match)
}

type EventName =
  | 'edit' | 'rapid-edit' | 'cancel' | 'autosave' | 'blur' | 'store-fails' | 'settle' | 'send-fails'
  | 'ack' | 'conflict' | 'retry' | 'read' | 'navigate' | 'owner-replaced' | 'reload' | 'close-tab'
  | 'reload-mid-write' | 'close-tab-commit-fails'

/**
 * Event table. `column` names the issue's column the event exercises; `when`
 * says when the event may happen; `run` drives the real field and records
 * any change to the user's intent in the world.
 */
const EVENTS: Record<EventName, { column: string; when: (w: World) => boolean; run: (w: World) => Promise<void> | void }> = {
  edit: {
    column: 'dirty',
    when: () => liveEditor() !== null,
    run: (w) => type(w, w.typed + ' w' + ++w.words),
  },
  'rapid-edit': {
    column: 'dirty',
    when: () => liveEditor() !== null,
    run: (w) => {
      type(w, w.typed + ' r' + ++w.words)
      type(w, w.typed + ' r' + ++w.words)
    },
  },
  cancel: {
    column: 'cancel',
    // The user types the acknowledged text back: A -> B -> A.
    when: (w) => liveEditor() !== null && w.typed !== server.text,
    run: (w) => type(w, server.text),
  },
  autosave: {
    column: 'autosave',
    when: () => !!liveEditor() && ctx!.timers.has(liveEditor()!.timerKey),
    // What the debounce callback does when it fires.
    run: () => fireDebounce(),
  },
  blur: {
    column: 'autosave',
    when: () => liveEditor() !== null,
    run: () => { liveEditor()!.textarea.dispatchEvent(new Event('blur')) },
  },
  'store-fails': {
    column: 'autosave',
    // The debounce fires and the durable queue refuses the write.
    when: () => !!liveEditor() && ctx!.timers.has(liveEditor()!.timerKey),
    run: () => {
      sync.failNext(1)
      fireDebounce()
    },
  },
  settle: { column: 'autosave', when: () => true, run: () => settle() },
  'send-fails': {
    column: 'autosave',
    // The sync runtime sent the row and the request failed: attempted, so immutable.
    when: () => !!oldestRow((r) => r.status === 'pending' && r.attempt_count === 0),
    run: () => {
      sync.attempt(oldestRow((r) => r.status === 'pending' && r.attempt_count === 0)!.op_id)
      sync.changed()
    },
  },
  ack: {
    column: 'acknowledged',
    when: () => !!oldestRow((r) => r.status === 'pending'),
    run: () => sync.ack(oldestRow((r) => r.status === 'pending')!.op_id, ++revision),
  },
  conflict: {
    column: 'conflict',
    when: () => !!oldestRow((r) => r.status === 'pending'),
    run: (w) => {
      w.conflicted = true
      sync.conflict(oldestRow((r) => r.status === 'pending')!.op_id)
    },
  },
  retry: {
    column: 'autosave',
    // A sync wake: the busy retry checks again, as its fallback timer would.
    when: () => true,
    run: () => sync.changed(),
  },
  read: {
    column: 'acknowledged',
    when: () => heldReads.length > 0,
    run: async () => {
      const read = heldReads.shift()!
      read.resolve(read.answer)
      await settle()
    },
  },
  navigate: {
    column: 'owner replacement',
    when: () => !!ctx,
    // Leave to another Folder through the leave flush, then come back.
    run: async () => {
      win.prksFlushPendingPrivateNotes(ctx!)
      await routeTo(ctx!, OTHER_FOLDER)
      await routeTo(ctx!, FOLDER)
    },
  },
  'owner-replaced': {
    column: 'owner replacement',
    when: () => !!ctx,
    // A same-Folder refresh: a new route generation and field, no leave flush.
    run: () => routeTo(ctx!, FOLDER),
  },
  reload: { column: 'reload', when: () => !!ctx, run: (w) => unload(w, false) },
  'close-tab': { column: 'reload', when: () => !!ctx, run: (w) => unload(w, true) },
  'reload-mid-write': { column: 'reload', when: () => !!ctx, run: (w) => unload(w, false, 'in-flight') },
  'close-tab-commit-fails': { column: 'reload', when: () => !!ctx, run: (w) => unload(w, true, 'fails') },
}

function fireDebounce() {
  const editor = liveEditor()!
  ctx!.clearTimer(editor.timerKey)
  if (editor.dirty) void win.prksEnqueuePrivateNotesSave(editor)
}

function type(w: World, text: string) {
  rebound = false
  const ta = liveEditor()!.textarea
  ta.value = text
  ta.dispatchEvent(new Event('input', { bubbles: true }))
  w.typed = text
}

function observe(): Observed {
  const editor = liveEditor()
  const s = liveSession()
  return {
    field: editor ? editor.textarea.value : null,
    server: server.text,
    rows: liveRows(),
    status: editor?.statusEl?.textContent ?? '',
    dirty: !!s && (s.dirty || s.state === 'drafting'),
    saving: !!s?.promise,
  }
}

/** The claims, checked after every step. */
function checkClaims(w: World, after: string) {
  const o = observe()
  const row = STATUS_CLAIMS[o.status]
  expect(row, `${after}: status "${o.status}" is not in the status table`).toBeDefined()
  const known = !!row!.gap && !w.strict.has(row!.gap.issue) && row!.gap.shows(o)
  expect(row!.holds(o) || known, `${after}: "${o.status}" claims ${row!.claim}; ${JSON.stringify(o)}`).toBe(true)
  // The field never drops or replaces what the user typed.
  if (o.field !== null) expect(o.field, `${after}: the field lost the newest edit`).toBe(w.typed)
}

const STRANDED = '#1583'

/** A busy retry still listens for a sync wake; its held fallback timer leaves a stale key behind. */
function retryArmed(): boolean {
  return !!liveEditor()?._prksBusyRetryStop
}

/**
 * Unsaved text with nothing armed to save it. After a refused store write
 * the status says "Could not save", and the user's next edit saves it.
 * Anything else is the open defect: the field holds an edit no save will
 * send until the user blurs, edits or leaves.
 */
function stranded(w: World, after: string) {
  const editor = liveEditor()
  const s = liveSession()
  if (!editor || !s || s.promise || ctx!.timers.has(editor.timerKey) || retryArmed()) return
  if (s.state === 'error' && observe().status === 'Could not save') {
    type(w, w.typed)
    return
  }
  if (!s.dirty && s.state !== 'drafting') return
  // A refused row needs the user: the text waits, by design, for an edit, blur or leave.
  if (liveRows().some((r) => r.status === 'conflict')) return
  expect(rebound && !w.strict.has(STRANDED), `${after}: the field holds an edit no save is armed for`).toBe(true)
  editor.textarea.dispatchEvent(new Event('blur'))
}

/** Every remaining save completes, then the server holds the newest edit. */
async function drain(w: World) {
  let idle = false
  for (let round = 0; round < 40; round++) {
    await settle()
    const editor = liveEditor()
    if (editor && ctx!.timers.has(editor.timerKey)) fireDebounce()
    else stranded(w, `${w.trace.join(' ')} (drain)`)
    while (heldReads.length) await EVENTS.read.run(w)
    const pending = oldestRow((r) => r.status === 'pending')
    if (pending) sync.ack(pending.op_id, ++revision)
    else sync.changed()
    await settle()
    const armed = !!liveEditor() && ctx!.timers.has(liveEditor()!.timerKey)
    const queued = !!oldestRow((r) => r.status === 'pending')
    idle = !queued && !armed && !retryArmed() && heldReads.length === 0 && !liveSession()?.promise
    if (idle && server.text === w.typed) return
    if (w.conflicted && round > 2) {
      // Nothing stays in flight. A retry may stay armed only as the wait behind the refused row.
      expect(liveSession()?.promise ?? null, `${w.trace.join(' ')}: a save stays in flight after the drain`).toBe(null)
      if (retryArmed()) {
        expect([observe().status, liveRows().some((r) => r.status === 'conflict')], `${w.trace.join(' ')}: an armed retry waits behind the refused row`)
          .toEqual(['Still syncing — wait or resolve the conflict in Diagnostics', true])
      }
      return
    }
  }
  expect(idle, `${w.trace.join(' ')}: the drain ends with nothing armed, queued or in flight`).toBe(true)
}

/**
 * Runs one order. `next` names each event in turn; a fixed order requires
 * every event to be possible, a generated one picks only possible events.
 */
async function runOrder(
  next: (w: World, step: number) => EventName | null,
  strict: string[] = [],
  /** A sequence's own check after each step. */
  onStep: (w: World) => void = () => undefined,
): Promise<World> {
  const w: World = { typed: server.text, conflicted: false, review: [], words: 0, trace: [], strict: new Set(strict) }
  ctx = await openFolder()
  checkClaims(w, 'open')
  for (let step = 1; ; step++) {
    const name = next(w, step)
    if (!name) break
    w.trace.push(name)
    const event = EVENTS[name]
    expect(event.when(w), `${w.trace.join(' ')}: ${name} is not possible here`).toBe(true)
    await event.run(w)
    checkClaims(w, w.trace.join(' '))
    onStep(w)
  }
  await drain(w)
  checkClaims(w, `${w.trace.join(' ')} (drained)`)
  const kept = await recoveryBodies()
  const listed = await reviewBodies()
  for (const body of w.review) {
    expect(kept, 'a body in Review stays stored until the user decides').toContain(body)
    expect(listed, 'a body in Review stays listed until the user decides').toContain(body)
  }
  if (w.conflicted) {
    // The user resolves the conflict; until then the newest edit is still held.
    expect([observe().field, server.text, ...liveRows().map((r) => r.payload.value)]).toContain(w.typed)
    return w
  }
  expect(server.text, `${w.trace.join(' ')}: the server holds the newest edit`).toBe(w.typed)
  expect(liveRows(), 'nothing stays queued').toEqual([])
  expect(liveEditor()!.textarea.value).toBe(w.typed)
  return w
}

function fixed(order: readonly EventName[]) {
  return (_w: World, step: number) => order[step - 1] ?? null
}

/* ---- generation: seeded, bounded ---- */

function rng(seed: number) {
  let a = seed >>> 0
  return function () {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const WEIGHTS: Array<[EventName, number]> = [
  ['edit', 5], ['rapid-edit', 2], ['cancel', 1], ['autosave', 5], ['blur', 1], ['store-fails', 1],
  ['settle', 4], ['send-fails', 3], ['ack', 5], ['conflict', 1], ['retry', 3], ['read', 4],
  ['navigate', 1], ['owner-replaced', 1], ['reload', 1], ['close-tab', 1],
  ['reload-mid-write', 1], ['close-tab-commit-fails', 1],
]

/** Picks a possible event by weight from the seeded stream, for `length` steps. */
function generated(seed: number, length: number) {
  const random = rng(seed)
  return (w: World, step: number): EventName | null => {
    if (step > length) return null
    const possible = WEIGHTS.filter(([name]) => EVENTS[name].when(w))
    let roll = random() * possible.reduce((sum, [, weight]) => sum + weight, 0)
    return possible.find(([, weight]) => (roll -= weight) < 0)![0]
  }
}

const SEED = 1517
const ORDERS = 32
const LENGTH = 14

/* ---- lifecycle ---- */

beforeAll(() => {
  win.prksSync = sync
  win.prksWorkspaceSnapshot = () => ({ focusedTabId: 'tab-1', mainTabId: 'tab-1' })
  win.prksOfflineReadEntity = (kind: string, id: string) => {
    const answer = readAnswer(kind, id)
    if (opening) return Promise.resolve(answer)
    return new Promise((resolve) => { heldReads.push({ answer, resolve, page: pageSeq }) })
  }
  win.prksOfflineInvalidateEntity = async () => undefined
  win.eval(ownerResourceSource)
  win.eval(tabContextSource)
  win.eval(workNotesStateSource)
  win.eval(pythonTextSource)
  win.eval(folderStateSource)
  win.eval(workNoteRecoverySource)
  win.eval(uiSource)
})

beforeEach(() => {
  idb = createFakeIdb()
  session = browser.sessionStorageWith({ [TEST_NAMES.runtimeSessionKey]: 'r-' + 'a'.repeat(32) })
  local = memoryStorage()
  sync.reset()
  folders[FOLDER] = { private_notes: SAVED, revision: 5 }
  folders[OTHER_FOLDER] = { private_notes: '', revision: 2 }
  revision = 5
  heldReads = []
  ctx = null
  rebound = false
  openWrite = false
  resetPage()
  startPage()
})

afterEach(async () => {
  page!.rt.dispose()
  page!.locks.releaseAll()
  resetPage()
  heldReads = []
  await settle()
})

/**
 * An open defect's sequence. It MUST fail with exactly `failure` until the
 * fix lands; a pass, or any other error, fails the test.
 */
function knownDefect(name: string, failure: RegExp, run: () => Promise<unknown>) {
  it(name, async () => {
    await expect(run()).rejects.toThrow(failure)
  })
}

describe('Folder Reminders tables', () => {
  it('cover every column of the issue with an event, and weigh every event', () => {
    const columns = new Set(Object.values(EVENTS).map((event) => event.column))
    expect([...columns].sort()).toEqual(['acknowledged', 'autosave', 'cancel', 'conflict', 'dirty', 'owner replacement', 'reload'])
    expect(new Set(WEIGHTS.map(([name]) => name))).toEqual(new Set(Object.keys(EVENTS)))
  })
})

describe('Folder Reminders sequences', () => {
  it('saves an edit through the debounce and says so', async () => {
    await runOrder(fixed(['edit', 'autosave', 'settle']))
    expect(observe().status).toBe('Saved')
  })

  // #1582: a refused row still reads as saved. Expected to fail until #1582 lands.
  knownDefect('#1582 does not say "Saved" for text the server refused',
    /^edit autosave settle conflict: "Saved" claims the server holds the shown text, or a queued row will send it/,
    () => runOrder(fixed(['edit', 'autosave', 'settle', 'conflict']), [REFUSED]))
  knownDefect('#1582 does not call the stored text unsaved after a refused row',
    /^edit autosave settle conflict cancel autosave settle: "Reminders changed elsewhere — copy your text, then reopen this folder" claims the shown text is not saved/,
    () => runOrder(fixed(['edit', 'autosave', 'settle', 'conflict', 'cancel', 'autosave', 'settle']), [REFUSED_STORED]))

  // #1583: a field bound again on unsaved text arms no save. Expected to fail until #1583 lands.
  knownDefect('#1583 arms the save of an unsaved edit after a same-Folder refresh',
    /^edit owner-replaced \(drain\): the field holds an edit no save is armed for/,
    () => runOrder(fixed(['edit', 'owner-replaced']), [STRANDED]))
  knownDefect('#1583 arms the save of an unsaved edit after a leave and return',
    /^edit autosave settle send-fails edit autosave settle navigate \(drain\): the field holds an edit no save is armed for/,
    () => runOrder(fixed(['edit', 'autosave', 'settle', 'send-fails', 'edit', 'autosave', 'settle', 'navigate']), [STRANDED]))

  // #534: text typed within the save debounce before a reload or tab close
  // comes back in the same field without Review, and is saved.
  for (const leave of ['reload', 'close-tab', 'reload-mid-write', 'close-tab-commit-fails'] as const) {
    it(`#534 restores text typed just before a ${leave}`, async () => {
      expect((await runOrder(fixed(['edit', leave]))).review).toEqual([])
      if (leave === 'reload-mid-write') expect(openWrite, 'the page went while the recovery write was open').toBe(true)
    })
  }

  it('keeps text typed behind a sent row and saves it once that row lands', () =>
    runOrder(fixed(['edit', 'autosave', 'settle', 'send-fails', 'edit', 'autosave', 'settle', 'ack', 'retry', 'settle', 'ack'])))

  it('measures an edit on the base it was typed on after another pane\'s save lands', async () => {
    ctx = await openFolder()
    const w: World = { typed: server.text, conflicted: false, review: [], words: 0, trace: [], strict: new Set() }
    type(w, SAVED + ' mine')
    // Another pane's row for this field is acknowledged: the observed base moves to revision 6.
    sync.ack(sync.foreign(FOLDER, 'private_notes', 'Other', 5).op_id, ++revision)
    await settle()
    fireDebounce()
    await settle()
    expect(sync.saves.at(-1)?.base.private_notes).toEqual({ value: SAVED, revision: 5 })
    expect(liveRows().map((r) => r.base_revision)).toEqual([5])
  })

  it('sends nothing after an unsent edit is typed back', async () => {
    await runOrder(fixed(['edit', 'cancel']))
    expect(server.revision).toBe(5)
  })

  it('says "Could not save" when the queue refuses the write, and saves on the next edit', async () => {
    let refused = 0
    await runOrder(fixed(['edit', 'store-fails', 'settle', 'edit', 'autosave', 'settle', 'ack']), [], (w) => {
      if (w.trace.join(' ') !== 'edit store-fails settle') return
      expect(observe().status).toBe('Could not save')
      refused += 1
    })
    expect(refused).toBe(1)
  })
})

describe('Folder Reminders generated orders', () => {
  for (let i = 0; i < ORDERS; i++) {
    it(`seed ${SEED + i}`, async () => {
      await runOrder(generated(SEED + i, LENGTH))
    })
  }
})

