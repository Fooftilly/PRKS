/**
 * Generated event orders for the Research Notes editor (#1517). The real
 * `works.js` editor session, `work-notes-state.js` and the editor-recovery
 * runtime run against the Work note queue double, a fake IndexedDB, and an
 * EasyMDE stand-in that keeps the real change handler and ACK subscriber.
 *
 * Two tables below are the contract: STATUS_CLAIMS says what each status text
 * claims and the evidence that claim needs, and EVENTS says when each event
 * may happen and what it does to the user's intent. Every order checks both
 * after every step, and checks convergence when it ends.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import ownerResourceSource from '../../../../frontend/js/owner-resource.js?raw'
import tabContextSource from '../../../../frontend/js/tab-context.js?raw'
import worksSource from '../../../../frontend/js/components/works.js?raw'
import noteStateSource from '../../../../frontend/js/note-state.js?raw'
import noteSaveSource from '../../../../frontend/js/note-save.js?raw'
import workNotesStateClassic from '../../../../frontend/js/work-notes-state.js?raw'
import syncDiagnosticsSource from '../../../../frontend/js/sync-diagnostics.js?raw'
import syncReconcileSource from '../../../../frontend/js/sync-reconcile.js?raw'
import workNoteRecoverySource from '../../../../frontend/js/work-note-recovery.js?raw'
import { TEST_NAMES, createFakeBrowser } from '../../lifecycle/editor-recovery/test-support/fake-env'
import { createFakeIdb, settle } from '../../lifecycle/editor-recovery/test-support/fake-idb'
import { codeMirrorOptions, type CodeMirrorOptions } from './test-support/codemirror-options'
import { createNoteQueue, memoryStorage, startRecoveryPage, type NoteRow, type RecoveryPage } from './test-support/work-note-harness'

const workNotesStateSource = syncReconcileSource + '\n' + workNotesStateClassic

type Ctx = {
  tabId: string
  generation: number
  destroyed: boolean
  ui: { workResearchNoteSession: { state: string } | null; researchNotesRecovery?: { candidates?: unknown[] } | null }
  root: HTMLElement
  timers: Map<string, unknown>
  setTimer: (name: string, tid: unknown) => void
  clearTimer: (name: string) => void
  setEntity: (type: string, value: unknown) => void
  getEntity: (type: string) => { id: string; text_content?: string } | null
  getResource: (name: string) => unknown
  resourceTicket: () => unknown
  beginRoute: (route: { name: string; params: { workId: string } }) => number
}

type W = Record<string, unknown> & {
  eval: (code: string) => void
  prksMountTabContext: (tabId: string, host: HTMLElement) => void
  prksGetTabContext: (tabId: string) => Ctx
  prksDestroyAllTabContexts: () => void
  prksResetResearchDraftsForTest: () => void
  prksEnqueueWorkResearchNotesSave: (ctx: Ctx, workId: string) => Promise<unknown>
  prksFlushPendingWorkResearchNotes: (ctx: Ctx) => void
  prksResearchNotesTextForWork: (workId: string, serverText: string, ctx: Ctx) => string
  prksEnsureWorkNotesBase: (ctx: Ctx, work: object) => Promise<unknown>
  prksRememberWorkNotesCanonical: (ctx: Ctx, work: object, source?: string) => unknown
  prksBindWorkNotesSync: (ctx: Ctx) => void
  prksRefreshPendingWorkNotes: () => Promise<unknown>
  prksRestoreResearchNotesRecovery: (ctx: Ctx, work: object) => Promise<unknown>
  initEasyMDE: (ctx: Ctx, work: { id: string }, ticket: unknown) => void
}
const win = window as unknown as W

const WORK = 'w1'
const OTHER_WORK = 'w2'
const SAVED = 'Saved note.'
const DEBOUNCE = 'saveNotesTimeout'
const BUSY_RETRY = 'researchNotesBusyRetry'

/* ---- the world: server, queue, reads, page and editor ---- */

const server = { text: SAVED, revision: 5 }
const sync = createNoteQueue(server)
const browser = createFakeBrowser()
let idb = createFakeIdb()
let session = browser.sessionStorageWith({ [TEST_NAMES.runtimeSessionKey]: 'r-' + 'a'.repeat(32) })
let local = memoryStorage()
let page: RecoveryPage | null = null
let pageSeq = 0
let revision = 5

/* An editor read answers when a `read` event lets it, with what the server
 * held when the read started. Reads while a Work opens answer at once. */
type HeldRead = { answer: unknown; resolve: (value: unknown) => void; page: number }
let heldReads: HeldRead[] = []
let opening = false

function readAnswer(type: string, workId: string) {
  return {
    value: type === 'work'
      ? { id: workId, text_content: workId === WORK ? server.text : '', private_notes: '', research_note_revision: workId === WORK ? server.revision : 0, private_note_revision: 0 }
      : { work_id: workId, research_note_revision: workId === WORK ? server.revision : 0, private_note_revision: 0 },
    source: 'server',
    cachedAt: null,
  }
}

/* The EasyMDE surface works.js uses. The change handler is the real one. */
type Mde = { text: string; handlers: Map<string, () => void> }
class FakeEasyMDE {
  record: Mde
  codemirror: { getInputField: () => HTMLElement; on: (e: string, h: () => void) => void; off: (e: string, h: () => void) => void } & CodeMirrorOptions
  constructor(options: { element: HTMLTextAreaElement }) {
    const record: Mde = { text: options.element.value, handlers: new Map() }
    this.record = record
    const input = document.createElement('textarea')
    this.codemirror = {
      ...codeMirrorOptions(),
      getInputField: () => input,
      on: (event, handler) => { record.handlers.set(event, handler) },
      off: (event, handler) => { if (record.handlers.get(event) === handler) record.handlers.delete(event) },
    }
  }
  value(next?: string) {
    if (next === undefined) return this.record.text
    this.record.text = next
    return undefined
  }
  toTextArea() {}
  cleanup() {}
  markdown(text: string) { return text }
}

function startPage() {
  page = startRecoveryPage({ browser, name: 'page-' + ++pageSeq, idb, session, local, withoutLocks: false })
}

let ctx: Ctx | null = null

/* The editor's own debounce and busy-retry timers fire only through the
 * `autosave` and `retry` events, so a generated order is replayable. */
function holdEditorTimers(owner: Ctx) {
  const setTimer = owner.setTimer.bind(owner)
  owner.setTimer = (name, tid) => {
    setTimer(name, tid)
    if (name === DEBOUNCE || name === BUSY_RETRY) clearTimeout(tid as ReturnType<typeof setTimeout>)
  }
}

/** The Work route's mount order: notes state, restore, then the editor. */
async function openWork(tabId = 'tab-1'): Promise<Ctx> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  win.prksMountTabContext(tabId, host)
  const owner = win.prksGetTabContext(tabId)
  holdEditorTimers(owner)
  await routeTo(owner, WORK)
  return owner
}

async function routeTo(owner: Ctx, workId: string) {
  opening = true
  try {
    owner.beginRoute({ name: 'work', params: { workId } })
    owner.root.innerHTML = '<div data-prks-role="editor-status"></div><textarea data-prks-role="research-notes-editor"></textarea>'
    const work = { id: workId, text_content: workId === WORK ? server.text : '', private_notes: '', research_note_revision: workId === WORK ? server.revision : 0, private_note_revision: 0 }
    owner.setEntity('work', work)
    win.prksBindWorkNotesSync(owner)
    await page!.rt.start()
    await win.prksRefreshPendingWorkNotes()
    win.prksRememberWorkNotesCanonical(owner, { ...work }, 'server')
    await win.prksEnsureWorkNotesBase(owner, { ...work })
    if (workId === WORK) await win.prksRestoreResearchNotesRecovery(owner, { id: workId })
    const field = owner.root.querySelector('[data-prks-role="research-notes-editor"]') as HTMLTextAreaElement
    field.value = win.prksResearchNotesTextForWork(workId, work.text_content, owner)
    win.initEasyMDE(owner, { id: workId }, owner.resourceTicket())
  } finally {
    opening = false
  }
}

type Notes = { workId: string; editor: { record: Mde }; drafting: boolean; pendingSave: boolean }

function liveNotes(): Notes | null {
  if (!ctx || ctx.destroyed) return null
  const notes = ctx.getResource('workNotes') as Notes | null
  return notes && notes.workId === WORK ? notes : null
}

function liveEditor(): Mde | null {
  return liveNotes()?.editor.record ?? null
}

function statusText(): string {
  const el = ctx?.root.querySelector('[data-prks-role="editor-status"]') as HTMLElement | null
  return el ? (el.innerText ?? el.textContent ?? '') : ''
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
    const entry = ctx?.ui.workResearchNoteSession as { recovery?: { flush(): Promise<void> } } | null
    if (commit === 'fails') {
      // The refusal has arrived before the page goes.
      idb.failCommits = 1000
      await entry?.recovery?.flush()
    } else {
      void entry?.recovery?.flush()
    }
  }
  page!.window.dispatchEvent(new Event('pagehide'))
  page!.rt.dispose()
  page!.locks.releaseAll()
  win.prksResetResearchDraftsForTest()
  win.prksDestroyAllTabContexts()
  document.body.innerHTML = ''
  heldReads = heldReads.filter((read) => read.page !== pageSeq)
  await settle()
  idb.failCommits = 0
  if (newTab) session = browser.sessionStorageWith()
  startPage()
  ctx = await openWork()
  /* Restore is automatic only when it cannot overwrite anything. Otherwise
   * the newest edit waits in Review, and the editor shows the queued body. */
  const shown = liveEditor()?.text
  if (shown !== undefined && shown !== w.typed && (await reviewBodies()).includes(w.typed)) {
    w.review.push(w.typed)
    w.typed = shown
  }
}

function ackRow(opId: string) {
  sync.ack(opId, ++revision)
}

async function reviewBodies(): Promise<string[]> {
  const candidates = (ctx?.ui.researchNotesRecovery?.candidates ?? []) as Array<{ draftId: string }>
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
  /** The newest body the user typed: the intent no step may lose. */
  typed: string
  /** A row reached `conflict`: convergence then needs the user. */
  conflicted: boolean
  /** Edits a reload left in Review: kept for the user, never dropped. */
  review: string[]
  trace: EventName[]
  words: number
}

type Observed = {
  editor: string | null
  server: string
  rows: NoteRow[]
  status: string
  /** The editor holds an edit not yet handed to a save. */
  drafting: boolean
  /** A save started and has not answered. */
  saving: boolean
}

const NOT_SAVED = 'Not saved: this note changed elsewhere. Edit to save it again.'
const REFUSED = 'Not saved: this note changed elsewhere. Resolve it in Diagnostics.'
const REFUSED_OTHER = 'Not saved: the server refused this note. Resolve it in Diagnostics.'

type Claim = {
  claim: string
  holds: (o: Observed) => boolean
}

/**
 * Status table. Each status the editor may show, the claim it makes, and
 * the evidence the claim needs. A status not in this table fails the order.
 */
const STATUS_CLAIMS: Record<string, Claim> = {
  '': { claim: 'nothing', holds: () => true },
  'Drafting...': { claim: 'an edit is not saved yet', holds: (o) => o.drafting },
  'Saving...': { claim: 'a save has started', holds: (o) => o.saving },
  'Restored unsaved changes': { claim: 'recovered text is shown, not saved', holds: (o) => o.editor !== null },
  'Waiting to sync': {
    claim: 'the shown body is queued and will sync',
    holds: (o) => o.server === o.editor || o.rows.some((r) => r.status === 'pending' && r.payload.text === o.editor),
  },
  'All changes saved': {
    claim: 'the server holds the shown body and nothing queued will change it',
    holds: (o) => o.editor === o.server && o.rows.every((r) => r.status === 'conflict' || r.payload.text === o.editor),
  },
  'Still syncing — wait or resolve the conflict in Diagnostics': { claim: 'the shown body waits behind an earlier save', holds: () => true },
  [REFUSED]: {
    claim: 'the server refused the shown body as a conflict',
    holds: (o) => o.rows.some((r) => r.status === 'conflict' && r.payload.text === o.editor),
  },
  [REFUSED_OTHER]: {
    claim: 'the server refused the shown body for another reason',
    holds: (o) => o.rows.some((r) => r.status === 'conflict' && r.payload.text === o.editor),
  },
  [NOT_SAVED]: { claim: 'the shown body is not saved and waits for an edit', holds: (o) => o.editor !== o.server },
}

function liveRows(): NoteRow[] {
  return sync.rows().filter((r) => r.entity_id === WORK && r.operation === 'SET_WORK_RESEARCH_NOTE')
}

function oldestRow(match: (r: NoteRow) => boolean): NoteRow | undefined {
  return liveRows().find(match)
}

type EventName =
  | 'edit' | 'rapid-edit' | 'cancel' | 'autosave' | 'settle' | 'send-fails' | 'ack'
  | 'conflict' | 'retry' | 'read' | 'navigate' | 'owner-replaced' | 'reload' | 'close-tab'
  | 'reload-mid-write' | 'close-tab-commit-fails'

/**
 * Event table. `column` names the issue's column the event exercises; `when`
 * says when the event may happen; `run` drives the real editor and records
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
    // The user types the acknowledged body back: A -> B -> A.
    when: (w) => liveEditor() !== null && w.typed !== server.text,
    run: (w) => type(w, server.text),
  },
  autosave: {
    column: 'autosave',
    when: () => !!ctx && ctx.timers.has(DEBOUNCE),
    // What the debounce callback does when it fires.
    run: () => {
      ctx!.clearTimer(DEBOUNCE)
      void win.prksEnqueueWorkResearchNotesSave(ctx!, WORK)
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
    run: () => ackRow(oldestRow((r) => r.status === 'pending')!.op_id),
  },
  conflict: {
    column: 'conflict',
    when: () => !!oldestRow((r) => r.status === 'pending'),
    // The editor reads the refused row from the queue after the runtime's change event.
    run: async (w) => {
      w.conflicted = true
      sync.conflict(oldestRow((r) => r.status === 'pending')!.op_id)
      await settle()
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
    // Leave to another Work through the leave flush, then come back.
    run: async () => {
      win.prksFlushPendingWorkResearchNotes(ctx!)
      await routeTo(ctx!, OTHER_WORK)
      await routeTo(ctx!, WORK)
    },
  },
  'owner-replaced': {
    column: 'owner replacement',
    when: () => !!ctx,
    // A same-Work refresh: a new route generation and editor, no leave flush.
    run: () => routeTo(ctx!, WORK),
  },
  reload: { column: 'reload', when: () => !!ctx, run: (w) => unload(w, false) },
  'close-tab': { column: 'reload', when: () => !!ctx, run: (w) => unload(w, true) },
  'reload-mid-write': { column: 'reload', when: () => !!ctx, run: (w) => unload(w, false, 'in-flight') },
  'close-tab-commit-fails': { column: 'reload', when: () => !!ctx, run: (w) => unload(w, true, 'fails') },
}

function type(w: World, text: string) {
  const editor = liveEditor()!
  editor.text = text
  editor.handlers.get('change')!()
  w.typed = text
}

function observe(): Observed {
  const notes = liveNotes()
  return {
    editor: notes ? notes.editor.record.text : null,
    server: server.text,
    rows: liveRows(),
    status: statusText(),
    drafting: !!notes?.drafting,
    saving: !!notes?.pendingSave,
  }
}

/** The claims, checked after every step. */
function checkClaims(w: World, after: string) {
  const o = observe()
  const row = STATUS_CLAIMS[o.status]
  expect(row, `${after}: status "${o.status}" is not in the status table`).toBeDefined()
  expect(row!.holds(o), `${after}: "${o.status}" claims ${row!.claim}; ${JSON.stringify(o)}`).toBe(true)
  // The editor never drops or replaces what the user typed.
  if (o.editor !== null) {
    expect(o.editor, `${after}: editor lost the newest edit`).toBe(w.typed)
  }
}

/** Every remaining save completes, then the server holds the newest edit. */
async function drain(w: World) {
  for (let round = 0; round < 40; round++) {
    await settle()
    if (ctx!.timers.has(DEBOUNCE)) await EVENTS.autosave.run(w)
    while (heldReads.length) await EVENTS.read.run(w)
    const pending = oldestRow((r) => r.status === 'pending')
    if (pending) ackRow(pending.op_id)
    else sync.changed()
    await settle()
    const idle = !pending && !ctx!.timers.has(DEBOUNCE) && heldReads.length === 0
    if (idle && (server.text === w.typed || (w.conflicted && round > 2))) break
  }
}

/**
 * Runs one order. `next` names each event in turn; a fixed order requires
 * every event to be possible, a generated one picks only possible events.
 */
async function runOrder(next: (w: World, step: number) => EventName | null): Promise<World> {
  const w: World = { typed: server.text, conflicted: false, review: [], words: 0, trace: [] }
  ctx = await openWork()
  checkClaims(w, 'open')
  for (let step = 1; ; step++) {
    const name = next(w, step)
    if (!name) break
    w.trace.push(name)
    const event = EVENTS[name]
    expect(event.when(w), `${w.trace.join(' ')}: ${name} is not possible here`).toBe(true)
    await event.run(w)
    checkClaims(w, w.trace.join(' '))
  }
  await drain(w)
  checkClaims(w, `${w.trace.join(' ')} (drained)`)
  const kept = await recoveryBodies()
  for (const body of w.review) expect(kept, 'a body in Review stays until the user decides').toContain(body)
  if (w.conflicted) {
    // The user resolves the conflict; until then the newest edit is still held.
    expect([observe().editor, server.text, ...liveRows().map((r) => r.payload.text)]).toContain(w.typed)
    return w
  }
  expect(server.text, `${w.trace.join(' ')}: the server holds the newest edit`).toBe(w.typed)
  expect(liveRows(), 'nothing stays queued').toEqual([])
  expect(liveEditor()!.text).toBe(w.typed)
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
  ['edit', 5], ['rapid-edit', 2], ['cancel', 1], ['autosave', 5], ['settle', 4],
  ['send-fails', 3], ['ack', 5], ['conflict', 1], ['retry', 3], ['read', 4],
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
  win.EasyMDE = FakeEasyMDE
  win.prksOfflineReadEntity = (type: string, workId: string) => {
    const answer = readAnswer(type, workId)
    if (opening) return Promise.resolve(answer)
    return new Promise((resolve) => { heldReads.push({ answer, resolve, page: pageSeq }) })
  }
  win.eval(ownerResourceSource)
  win.eval(tabContextSource)
  win.eval(noteStateSource)
  win.eval(workNotesStateSource)
  win.eval(workNoteRecoverySource)
  win.eval(noteSaveSource)
  win.prksOfflineRuntimeState = () => 'online'
  win.eval(syncDiagnosticsSource)
  win.eval(worksSource)
})

beforeEach(() => {
  idb = createFakeIdb()
  session = browser.sessionStorageWith({ [TEST_NAMES.runtimeSessionKey]: 'r-' + 'a'.repeat(32) })
  local = memoryStorage()
  sync.reset()
  server.text = SAVED
  server.revision = 5
  revision = 5
  heldReads = []
  ctx = null
  startPage()
})

afterEach(async () => {
  page!.rt.dispose()
  page!.locks.releaseAll()
  win.prksResetResearchDraftsForTest()
  win.prksDestroyAllTabContexts()
  document.body.innerHTML = ''
  heldReads = []
  await settle()
})

describe('Research Notes tables', () => {
  it('cover every column of the issue with an event, and weigh every event', () => {
    const columns = new Set(Object.values(EVENTS).map((event) => event.column))
    expect([...columns].sort()).toEqual(['acknowledged', 'autosave', 'cancel', 'conflict', 'dirty', 'owner replacement', 'reload'])
    expect(new Set(WEIGHTS.map(([name]) => name))).toEqual(new Set(Object.keys(EVENTS)))
  })
})

describe('Research Notes defect sequences', () => {
  // #465: text typed after a failed send was never saved, yet read as saved.
  it('#465 keeps a body typed behind a failed send and saves it', async () => {
    const w = await runOrder(fixed(['edit', 'autosave', 'settle', 'send-fails', 'edit', 'autosave', 'settle', 'ack', 'retry', 'settle', 'ack', 'settle']))
    expect(w.words).toBe(2)
  })

  // #465, second half: an older body's acknowledgement read as saving the shown body.
  it('#465 does not read as saved when an older body is acknowledged after leave, return and A -> B -> A', async () => {
    await runOrder(fixed(['rapid-edit', 'autosave', 'settle', 'navigate', 'send-fails', 'navigate', 'cancel', 'autosave', 'ack', 'settle']))
    expect(observe().status).not.toBe(NOT_SAVED)
  })

  // #609: a refused save read as "Waiting to sync", and after a reload the
  // refused body came back with no status.
  it('#609 says a body the server refused is not saved', async () => {
    await runOrder(fixed(['edit', 'autosave', 'settle', 'conflict', 'settle']))
    expect(observe().status).toBe(REFUSED)
  })
  // The refusal arrives while the save call still settles; the settle paint must not hide it.
  it('#609 says a body refused before its save settled is not saved', async () => {
    await runOrder(fixed(['edit', 'autosave', 'conflict']))
    expect(observe().status).toBe(REFUSED)
  })
  // The refusal arrives after the save's last read of the queue has started.
  it('#609 says a body refused behind the last read of its save is not saved', async () => {
    const w = await runOrder(fixed([]))
    const store = (win.prksSync as { store: { listOperations(): Promise<unknown> } }).store
    const list = store.listOperations
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let reads = 0
    try {
      await EVENTS.edit.run(w)
      store.listOperations = async () => {
        const rows = await list.call(store)
        if (sync.rows().some((r) => r.status === 'pending') && ++reads === 3) await gate
        return rows
      }
      await EVENTS.autosave.run(w)
      await settle()
      expect(reads).toBe(3)
      sync.conflict(oldestRow((r) => r.status === 'pending')!.op_id)
      await settle()
      release()
      await settle()
    } finally {
      store.listOperations = list
    }
    expect(observe().status).toBe(REFUSED)
  })
  // The same, with a same-Work remount while the save settles: the new editor must not keep the save's status.
  it('#609 says a body refused before its save settled is not saved after a remount', async () => {
    const w = await runOrder(fixed([]))
    const save = win.prksSaveWorkNoteDurably as (...args: unknown[]) => Promise<unknown>
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    win.prksSaveWorkNoteDurably = async (...args: unknown[]) => {
      const saved = await save(...args)
      await gate
      return saved
    }
    try {
      await EVENTS.edit.run(w)
      await EVENTS.autosave.run(w)
      await settle()
      await EVENTS['owner-replaced'].run(w)
      sync.conflict(oldestRow((r) => r.status === 'pending')!.op_id)
      await settle()
      release()
      await settle()
    } finally {
      win.prksSaveWorkNoteDurably = save
    }
    expect(observe().status).toBe(REFUSED)
  })
  // A refusal that is not a revision conflict, such as a Work deleted on the server.
  it('#609 names a refusal that is not a conflict, live and after a reload', async () => {
    const w = await runOrder(fixed(['edit', 'autosave', 'settle', 'conflict']))
    const refused = sync.rows().find((r) => r.status === 'conflict')!
    Object.assign(refused, { server_result: { code: 'ENTITY_NOT_FOUND' } })
    sync.changed()
    await settle()
    expect(observe().status).toBe(REFUSED_OTHER)
    await EVENTS.reload.run(w)
    expect(observe().status).toBe(REFUSED_OTHER)
  })
  it('#2071 shows a newer note after a save whose text was repaired', async () => {
    const w = await runOrder(fixed([]))
    const editor = liveEditor()!
    w.typed = editor.text = 'call back \ud83d tomorrow'
    editor.handlers.get('change')!()
    await win.prksEnqueueWorkResearchNotesSave(ctx!, WORK)
    await settle()
    ackRow(sync.rows()[0]!.op_id)
    await settle()
    expect(server.text).toBe('call back \ufffd tomorrow')
    await routeTo(ctx!, WORK)

    await routeTo(ctx!, OTHER_WORK)
    server.text = 'newer note from another device'
    server.revision = ++revision
    await routeTo(ctx!, WORK)
    await settle()
    expect(liveEditor()!.text).toBe('newer note from another device')
    expect(await reviewBodies()).toEqual([])
  })
  it('#2071 knows its own repaired save when the user types while it is sent', async () => {
    await runOrder(fixed([]))
    const type = (text: string) => {
      const editor = liveEditor()!
      editor.text = text
      editor.handlers.get('change')!()
      return win.prksEnqueueWorkResearchNotesSave(ctx!, WORK)
    }
    await type('call back \ud83d one')
    await settle()
    const first = sync.rows()[0]!
    sync.attempt(first.op_id)
    void type('call back \ud83d one two')
    await settle()
    ackRow(first.op_id)
    await settle()
    await EVENTS.retry.run({ typed: '', conflicted: false, review: [], words: 0, trace: [] })
    await settle()
    expect(sync.rows()).toMatchObject([{ payload: { text: 'call back \ufffd one two' }, base_revision: revision }])
  })
  it('#2071 shows the answer to a repaired save while the editor holds the typed text', async () => {
    await runOrder(fixed([]))
    const type = async (text: string) => {
      const editor = liveEditor()!
      editor.text = text
      editor.handlers.get('change')!()
      await win.prksEnqueueWorkResearchNotesSave(ctx!, WORK)
      await settle()
    }
    await type('call back \ud83d')
    ackRow(sync.rows()[0]!.op_id)
    await settle()
    expect(observe().status).toBe('All changes saved')
    await type('call back \ud83d two')
    sync.conflict(sync.rows()[0]!.op_id)
    await settle()
    expect(observe().status).toBe(REFUSED)
  })
  it('#2071 shows the server note after the discard of a refused repaired save', async () => {
    const w = await runOrder(fixed([]))
    const editor = liveEditor()!
    editor.text = 'call back \ud83d'
    editor.handlers.get('change')!()
    await win.prksEnqueueWorkResearchNotesSave(ctx!, WORK)
    await settle()
    const rows = sync.rows()
    const refused = rows[0]!
    sync.conflict(refused.op_id)
    await settle()
    server.text = 'newer note from another device'
    server.revision = ++revision
    rows.splice(rows.indexOf(refused), 1)
    ;(win.prksResearchNotesConflictDiscarded as (op: NoteRow) => void)(refused)
    sync.changed()
    await settle()
    while (heldReads.length) await EVENTS.read.run(w)
    expect(observe()).toMatchObject({ editor: 'newer note from another device', status: '' })
  })
  // An unreadable queue proves nothing: the warning stays until a read succeeds.
  it('#609 keeps the warning while the queue cannot be read', async () => {
    const w = await runOrder(fixed(['edit', 'autosave', 'settle', 'conflict']))
    const listOperations = sync.store.listOperations
    sync.store.listOperations = () => Promise.reject(new Error('unreadable'))
    try {
      sync.changed()
      await settle()
      expect(observe().status).toBe(REFUSED)
    } finally {
      sync.store.listOperations = listOperations
    }
    const rows = sync.rows()
    const refused = rows.find((r) => r.status === 'conflict')!
    rows.splice(rows.indexOf(refused), 1)
    ;(win.prksResearchNotesConflictDiscarded as (op: NoteRow) => void)(refused)
    sync.changed()
    await settle()
    while (heldReads.length) await EVENTS.read.run(w)
    expect(observe().status).toBe('')
  })
  // Diagnostics "Discard local change": the row goes and the editor rereads the note.
  it('#609 drops the warning once Diagnostics discards the refused row', async () => {
    const w = await runOrder(fixed(['edit', 'autosave', 'settle', 'conflict']))
    expect(observe().status).toBe(REFUSED)
    const rows = sync.rows()
    const refused = rows.find((r) => r.status === 'conflict')!
    rows.splice(rows.indexOf(refused), 1)
    ;(win.prksResearchNotesConflictDiscarded as (op: NoteRow) => void)(refused)
    sync.changed()
    await settle()
    while (heldReads.length) await EVENTS.read.run(w)
    expect(observe().editor).toBe(server.text)
    expect(observe().status).toBe('')
  })
  // The editor mounts on the refused body with no sync event to come.
  for (const leave of ['reload', 'close-tab', 'navigate'] as const) {
    it(`#609 still says a refused body is not saved after a ${leave}`, async () => {
      const w = await runOrder(fixed(['edit', 'autosave', 'settle', 'conflict']))
      await EVENTS[leave].run(w)
      expect(observe().editor).not.toBe(server.text)
      expect(observe().status).toBe(REFUSED)
    })
  }

  // An unsent edit undone after a same-Work refresh came back on reload: the
  // refresh split the lineage, and the old lineage kept the undone body.
  it('restores the undone body, not the older one, after a refresh and a reload', () =>
    runOrder(fixed(['edit', 'autosave', 'owner-replaced', 'cancel', 'autosave', 'reload'])))

  // No stale body may come back: a refresh, a new edit and a tab close whose
  // recovery commit fails restore the new edit.
  it('restores the new edit after a refresh and a tab close whose commit fails', () =>
    runOrder(fixed(['edit', 'autosave', 'owner-replaced', 'edit', 'close-tab-commit-fails'])))
  it('restores the new edit after a refresh with nothing queued and a tab close whose commit fails', () =>
    runOrder(fixed(['owner-replaced', 'edit', 'close-tab-commit-fails'])))

  // #1535: a leave and return, or a same-Work refresh, while a save is queued
  // kept the session but dropped its lineage. The next edit then had no base,
  // so a reload sent it to Review, and a blocked A -> B -> A read as changed elsewhere.
  for (const [route, label] of [['navigate', 'leave and return'], ['owner-replaced', 'same-Work refresh']] as const) {
    for (const leave of ['reload', 'close-tab'] as const) {
      it(`#1535 restores text typed after a ${label} with a queued save before a ${leave}`, async () => {
        expect((await runOrder(fixed(['edit', 'autosave', route, 'edit', leave]))).review).toEqual([])
      })
      it(`#1535 restores text typed after a ${label} with a settled queued save before a ${leave}`, async () => {
        expect((await runOrder(fixed(['edit', 'autosave', 'settle', route, 'edit', leave]))).review).toEqual([])
      })
    }
    it(`#1535 saves a blocked A -> B -> A after a ${label} without "changed elsewhere"`, async () => {
      await runOrder(fixed(['edit', 'autosave', 'settle', route, 'send-fails', 'cancel', 'autosave', 'settle', 'ack', 'settle']))
      expect(observe().status).not.toBe(NOT_SAVED)
    })
  }

  // #1552: a same-Work refresh cleared the debounce with the old route's
  // timers, so the edit waited for the leave flush.
  // `autosave` is possible only while the debounce is armed.
  it('keeps the save debounce of an unsaved edit across a same-Work refresh', () =>
    runOrder(fixed(['edit', 'owner-replaced', 'autosave', 'settle', 'ack'])))

  // #1576: the lineage lost its own queued save at a page boundary. The next
  // edit then went to Review, an undone edit came back, or an A -> B -> A
  // body read as changed elsewhere and was not saved.
  for (const order of [
    ['edit', 'autosave', 'close-tab', 'edit', 'reload'],
    ['edit', 'autosave', 'close-tab', 'edit', 'ack', 'reload'],
    ['edit', 'autosave', 'edit', 'close-tab-commit-fails'],
    ['edit', 'autosave', 'ack', 'edit', 'autosave', 'edit', 'reload'],
  ] as const) {
    it(`#1576 restores in the same pane: ${order.join(' ')}`, async () => {
      expect((await runOrder(fixed(order))).review).toEqual([])
    })
  }
  // An earlier own row was acknowledged; the newer save has not recorded its op id when the page goes.
  // B is typed before A's acknowledgement, so the lineage keeps A's provenance.
  async function saveAfterAcknowledgedOwnRow(w: World) {
    for (const name of ['edit', 'autosave', 'settle', 'edit', 'ack', 'settle'] as const) await EVENTS[name].run(w)
    const save = win.prksSaveWorkNoteDurably as (...args: unknown[]) => Promise<unknown>
    win.prksSaveWorkNoteDurably = async (...args: unknown[]) => {
      const saved = await save(...args)
      await new Promise<void>(() => {})
      return saved
    }
    try {
      await EVENTS.autosave.run(w)
      await settle()
    } finally {
      win.prksSaveWorkNoteDurably = save
    }
  }
  it('#1576 knows the row a save started before the page went, after an earlier own row was acknowledged', async () => {
    const w = await runOrder(fixed([]))
    await saveAfterAcknowledgedOwnRow(w)
    for (const name of ['edit', 'close-tab-commit-fails'] as const) await EVENTS[name].run(w)
    expect(w.review).toEqual([])
  })
  for (const leave of ['reload', 'close-tab'] as const) {
    it(`#1576 saves A -> B -> A behind that row after a ${leave}`, async () => {
      const w = await runOrder(fixed([]))
      await saveAfterAcknowledgedOwnRow(w)
      for (const name of ['send-fails', leave, 'cancel', 'autosave', 'settle', 'ack', 'settle'] as const) await EVENTS[name].run(w)
      expect(w.review).toEqual([])
      expect(observe().status).not.toBe(NOT_SAVED)
    })
  }
  // Two saves overlap: the first one's settlement must not drop the record
  // of the body the second one started to queue, and the page goes first.
  it('#1576 knows the row a save started before the page went, behind an overlapping save', async () => {
    const w = await runOrder(fixed([]))
    const save = win.prksSaveWorkNoteDurably as (...args: unknown[]) => Promise<unknown>
    const gates: Array<() => void> = []
    win.prksSaveWorkNoteDurably = async (...args: unknown[]) => {
      const saved = await save(...args)
      await new Promise<void>((resolve) => gates.push(resolve))
      return saved
    }
    try {
      await EVENTS.edit.run(w)
      await EVENTS.autosave.run(w)
      await settle()
      await EVENTS.edit.run(w)
      await EVENTS.autosave.run(w)
      await settle()
      expect(gates).toHaveLength(2)
      await EVENTS.edit.run(w)
      gates[0]!()
      await settle()
      await EVENTS['close-tab-commit-fails'].run(w)
    } finally {
      win.prksSaveWorkNoteDurably = save
    }
    expect(w.review).toEqual([])
  })
  it('#1576 never brings back an undone edit after a tab close', () =>
    runOrder(fixed(['edit', 'autosave', 'close-tab', 'cancel', 'navigate', 'close-tab'])))
  for (const leave of ['reload', 'close-tab'] as const) {
    it(`#1576 saves A -> B -> A behind an attempted save after a ${leave}`, async () => {
      await runOrder(fixed(['edit', 'autosave', 'send-fails', leave, 'cancel']))
      expect(observe().status).not.toBe(NOT_SAVED)
    })
  }
  for (const seed of [1574, 1958, 2021]) {
    it(`#1576 seed ${seed}`, () => runOrder(generated(seed, LENGTH)))
  }

  // #466: text typed in the last seconds before a reload or tab close was lost.
  // The saved note did not change, so the text comes back in the same pane without Review.
  // The page's own pagehide saves what IndexedDB has not committed, in flight or refused.
  for (const leave of ['reload', 'close-tab', 'reload-mid-write', 'close-tab-commit-fails'] as const) {
    it(`#466 restores text typed just before a ${leave}`, async () => {
      expect((await runOrder(fixed(['edit', leave]))).review).toEqual([])
    })
    it(`#466 restores text typed behind a failed send before a ${leave}`, async () => {
      expect((await runOrder(fixed(['edit', 'autosave', 'settle', 'send-fails', 'edit', leave]))).review).toEqual([])
    })
  }
})

describe('#1678 acceptance: one save owner per editing session', () => {
  /** The live recovery record of the Work note, with its body. */
  async function ownRecord() {
    const records = (await page!.rt.store.listAll()).filter((r) => r.entityId === WORK && r.status !== 'discarded')
    expect(records, 'one live recovery record').toHaveLength(1)
    const body = await page!.rt.store.getBody(records[0]!.draftId)
    return { record: records[0]!, body: body ? body.body : null }
  }

  async function run(w: World, order: readonly EventName[]) {
    for (const name of order) {
      w.trace.push(name)
      expect(EVENTS[name].when(w), `${w.trace.join(' ')}: ${name} is not possible here`).toBe(true)
      await EVENTS[name].run(w)
      checkClaims(w, w.trace.join(' '))
    }
  }

  /** Lets the waiting save go once the earlier row has answered; returns the row it queues. */
  async function nextSave(w: World) {
    await run(w, ['retry', 'settle'])
    if (ctx!.timers.has(DEBOUNCE)) await run(w, ['autosave', 'settle'])
    return liveRows().filter((r) => r.status === 'pending')
  }

  const SAVED_STATUS = 'All changes saved'
  const WAITING = 'Still syncing — wait or resolve the conflict in Diagnostics'

  it('restores newer typing behind a held save after leave and reload, and sends it on the acknowledged revision', async () => {
    const w = await runOrder(fixed([]))
    await run(w, ['edit', 'autosave', 'settle', 'send-fails', 'edit', 'autosave', 'settle'])
    const held = liveRows()[0]!
    const before = await ownRecord()
    await run(w, ['navigate', 'reload'])
    expect(w.review).toEqual([])
    expect(observe().editor).toBe(w.typed)
    expect(observe().status).toBe(WAITING)
    const { record, body } = await ownRecord()
    expect(body).toBe(w.typed)
    expect(record.draftId).toBe(before.record.draftId)
    expect(record.owner).toMatchObject({ runtimeId: before.record.owner.runtimeId, pageInstanceId: page!.rt.identity.pageInstanceId, paneId: 'tab-1' })
    expect(record.base.revision).toBe(5)
    expect(record.pipeline?.ownQueued?.opId).toBe(held.op_id)
    expect(liveRows()).toEqual([held])

    ackRow(held.op_id)
    await run(w, ['settle'])
    const next = await nextSave(w)
    expect(next).toHaveLength(1)
    expect(next[0]).toMatchObject({ payload: { text: w.typed }, base_revision: 6 })
    expect(observe().status).not.toBe(SAVED_STATUS)
    await run(w, ['ack', 'settle'])
    expect(server).toEqual({ text: w.typed, revision: 7 })
    expect(observe().status).toBe(SAVED_STATUS)
  })

  it('keeps its own save when another tab\'s save of the same Work is acknowledged, and its text when refused', async () => {
    const w = await runOrder(fixed([]))
    await run(w, ['edit', 'autosave', 'settle'])
    const ours = liveRows()[0]!
    sync.foreign('SET_WORK_RESEARCH_NOTE', WORK, 'Other tab')
    const theirs = liveRows().find((r) => r !== ours)!
    ackRow(theirs.op_id)
    await run(w, ['settle'])
    expect(server.text).toBe('Other tab')
    expect(observe().status).not.toBe(SAVED_STATUS)
    expect(liveRows()).toEqual([ours])
    expect(ours).toMatchObject({ payload: { text: w.typed }, base_revision: 5 })
    expect((await ownRecord()).record.pipeline?.ownQueued?.opId).toBe(ours.op_id)

    sync.conflict(ours.op_id)
    await run(w, ['settle'])
    expect(observe().status).toBe(REFUSED)
    await run(w, ['reload'])
    expect(w.review).toEqual([])
    expect(observe().editor).toBe(w.typed)
    expect(observe().status).toBe(REFUSED)
    expect((await ownRecord()).body).toBe(w.typed)
  })

  it('keeps newer typing behind a refused save across a reload and queues nothing over it', async () => {
    const w = await runOrder(fixed([]))
    await run(w, ['edit', 'autosave', 'settle', 'send-fails', 'edit', 'autosave', 'settle'])
    const refused = liveRows()[0]!
    sync.conflict(refused.op_id)
    await run(w, ['settle'])
    expect(observe().status).toBe(WAITING)
    await run(w, ['reload', 'edit', 'autosave', 'settle'])
    expect(w.review).toEqual([])
    expect(observe().editor).toBe(w.typed)
    expect(observe().status).toBe(WAITING)
    expect((await ownRecord()).body).toBe(w.typed)
    expect(liveRows().map((r) => r.op_id)).toEqual([refused.op_id])
  })

  it('does not read as saved after a late acknowledgment of an older save, and bases the next save on it', async () => {
    const w = await runOrder(fixed([]))
    await run(w, ['edit', 'autosave', 'settle', 'edit', 'reload'])
    expect(observe().status).toBe('Restored unsaved changes')
    await run(w, ['ack', 'settle'])
    expect(server.text).not.toBe(w.typed)
    expect(observe().status).not.toBe(SAVED_STATUS)
    expect((await ownRecord()).record.base.revision).toBe(6)
    const next = await nextSave(w)
    expect(next).toHaveLength(1)
    expect(next[0]).toMatchObject({ payload: { text: w.typed }, base_revision: 6 })
    await run(w, ['ack', 'settle'])
    expect(observe().status).toBe(SAVED_STATUS)
  })
})

describe('Research Notes generated orders', () => {
  for (let i = 0; i < ORDERS; i++) {
    it(`seed ${SEED + i}`, async () => {
      await runOrder(generated(SEED + i, LENGTH))
    })
  }
})

