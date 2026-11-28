/**
 * Generated event orders for one Processing queue card (#1517). The real
 * page, queue and card run against a queue API double whose saves and reads
 * answer only when an event lets them.
 *
 * STATUS_CLAIMS says what each save-status text claims and the evidence it
 * needs; EXITS says how each way of leaving must treat unsaved edits; EVENTS
 * says when each event may happen. Every generated order checks all three
 * after every step. The draft is saved only by Save draft: there is no
 * autosave, so "dirty" means the shown draft differs from the painted item.
 */
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PrksApiError } from '../../api/http'
import type { ProcessingItem, ProcessingItemEdit } from '../../api/processing-items'
import { processingItemRow } from '../../api/processing-items.fixtures'
import { resetRouteSurfaceForTests } from '../../route-surface/lifecycle'
import type { ProcessingQueueApi } from './queue'
import { assessProcessingQueueLeave, presentProcessingQueue } from './session'

const FIELDS = ['title', 'year'] as const
type Field = (typeof FIELDS)[number]
type Draft = Record<Field, string>

type Deferred<T> = { resolve: (value: T) => void; reject: (error: unknown) => void }
type HeldSave = Deferred<ProcessingItem> & { revision: number; edit: ProcessingItemEdit }
type HeldRead = Deferred<{ items: ProcessingItem[]; nextCursor: null }> & { answer: ProcessingItem; writes: number }

/* ---- the server double ---- */

let server: { revision: number; draft: Draft }
let saves: HeldSave[]
let reads: HeldRead[]
/** Moves when a save starts or answers; a read taken across a move is stale. */
let writes: number

function serverItem(): ProcessingItem {
  const row = processingItemRow()
  return processingItemRow({ revision: server.revision, draft: { ...row.draft!, ...server.draft } })
}

function api(): ProcessingQueueApi {
  return {
    list: vi.fn(() => {
      const answer = serverItem()
      return new Promise((resolve, reject) => { reads.push({ answer, writes, resolve, reject }) })
    }),
    upload: vi.fn(),
    update: vi.fn((_id: string, revision: number, edit: ProcessingItemEdit) =>
      new Promise<ProcessingItem>((resolve, reject) => {
        writes += 1
        saves.push({ revision, edit, resolve, reject })
      })),
    remove: vi.fn(),
    importOne: vi.fn(),
    importMany: vi.fn(),
  } as unknown as ProcessingQueueApi
}

/* ---- the page ---- */

let el: HTMLElement
let owner: object
let confirms: number

async function flush(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

function card(): HTMLElement {
  return el.querySelector<HTMLElement>('[data-processing-item-id="item-1"]')!
}

function input(field: Field): HTMLInputElement {
  return card().querySelector<HTMLInputElement>(`[data-field="${field}"]`)!
}

function shown(): Draft {
  return { title: input('title').value, year: input('year').value }
}

function statusText(): string {
  return (card().querySelector('[data-processing-save-status]')?.textContent ?? '').trim()
}

function errorShown(): boolean {
  return !!card().querySelector('[data-processing-error]')
}

/* ---- the model ---- */

type World = {
  /** What the user typed: the card must keep showing it. */
  typed: Draft
  /** The item the page last painted the card from. */
  painted: Draft
  /** Typed when Save was pressed, until that save answers. */
  submitted: Draft | null
  /** The last save answered with a failure or a refusal. */
  failed: boolean
  /** What this card's last successful save stored, until another save is sent or fails. */
  saved: Draft | null
  words: number
  trace: EventName[]
  /** Open defects this order checks without their gap allowance. */
  strict: Set<string>
}

const same = (a: Draft, b: Draft) => FIELDS.every((field) => a[field] === b[field])
const dirty = (w: World) => !same(w.typed, w.painted)

type Observed = { shown: Draft; server: Draft; status: string; error: boolean }

/** Save-status table: each text, its claim and the evidence it needs. */
const STATUS_CLAIMS: Record<string, { claim: string; holds: (o: Observed, w: World) => boolean }> = {
  '': { claim: 'nothing to save', holds: (_o, w) => !dirty(w) },
  'Saving…': { claim: 'a save is in flight', holds: (_o, w) => w.submitted !== null },
  'Unsaved changes. Save the draft before importing.': { claim: 'the shown draft is not saved', holds: (_o, w) => dirty(w) },
  // The card cannot see a later save from elsewhere; it claims its own save's answer.
  'Draft saved.': { claim: 'this card\'s last save stored the shown draft', holds: (o, w) => w.saved !== null && same(o.shown, w.saved) },
}

type Exit = {
  rule: string
  /** When leaving this way MUST be guarded. */
  expected: (w: World) => boolean
  /** True when leaving this way would protect the shown draft. */
  guards: () => Promise<boolean>
  gap?: { issue: string }
}

/**
 * Exit table: how each way of leaving treats the card. Each MUST guard
 * exactly when `expected` says. Checking an exit never leaves: a
 * confirmation answers Keep editing, and an unload is only offered.
 */
const EXITS: Record<string, Exit> = {
  navigate: {
    rule: 'in-app leave asks before discarding',
    expected: dirty,
    guards: async () => {
      const before = confirms
      const answer = await assessProcessingQueueLeave(owner)
      return answer !== null && confirms === before + 1
    },
  },
  reload: {
    rule: 'reload or tab close warns or keeps a draft',
    expected: dirty,
    guards: async () => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    },
    gap: { issue: '#621' },
  },
  import: {
    rule: 'Import is unavailable while the draft is unsaved or saving',
    expected: (w) => dirty(w) || w.submitted !== null,
    guards: async () => card().querySelector<HTMLButtonElement>('[data-processing-import]')!.disabled,
  },
}

type EventName = 'edit' | 'edit-year' | 'cancel' | 'save' | 'save-lands' | 'save-fails' | 'remote' | 'refresh' | 'read'

/** Each event names the issue's column it exercises. */
const EVENTS: Record<EventName, { column: string; when: (w: World) => boolean; run: (w: World) => Promise<void> | void }> = {
  edit: { column: 'dirty', when: () => true, run: (w) => type(w, 'title', w.typed.title + ' w' + ++w.words) },
  'edit-year': { column: 'dirty', when: () => true, run: (w) => type(w, 'year', String(1900 + ++w.words)) },
  cancel: {
    column: 'cancel',
    // The user types the painted values back.
    when: (w) => dirty(w),
    run: (w) => { for (const field of FIELDS) type(w, field, w.painted[field]) },
  },
  save: {
    column: 'acknowledged',
    // Save draft is enabled only for a dirty, idle card.
    when: (w) => dirty(w) && w.submitted === null,
    run: (w) => {
      // A new save clears the last one's message.
      w.submitted = { ...w.typed }
      w.failed = false
      w.saved = null
      card().querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit'))
    },
  },
  'save-lands': {
    column: 'acknowledged',
    when: () => saves.length > 0,
    run: (w) => {
      const save = saves.shift()!
      expectSent(w, save)
      writes += 1
      if (save.revision !== server.revision) {
        // Saved elsewhere since this card was painted: refused with the item as it now is.
        const current = serverItem()
        save.reject(new PrksApiError('REVISION_CONFLICT', 409, 'REVISION_CONFLICT', { message: 'The item changed since that revision.', item: current }))
        settleSave(w, { ...server.draft }, true)
        return
      }
      server.revision += 1
      const edit = save.edit as Partial<Draft>
      server.draft = { title: edit.title ?? server.draft.title, year: edit.year ?? server.draft.year }
      save.resolve(serverItem())
      settleSave(w, { ...server.draft }, false)
    },
  },
  'save-fails': {
    column: 'acknowledged',
    when: () => saves.length > 0,
    run: (w) => {
      const save = saves.shift()!
      expectSent(w, save)
      save.reject(new Error('network'))
      writes += 1
      w.submitted = null
      w.failed = true
      w.saved = null
    },
  },
  remote: {
    column: 'conflict',
    // Another tab saves this item's title.
    when: () => true,
    run: (w) => {
      server.revision += 1
      server.draft = { ...server.draft, title: server.draft.title + ' r' + ++w.words }
    },
  },
  refresh: {
    column: 'owner replacement',
    when: () => reads.length === 0,
    run: () => { el.querySelector<HTMLButtonElement>('[data-processing-refresh]')!.click() },
  },
  read: {
    column: 'owner replacement',
    when: () => reads.length > 0,
    run: (w) => {
      const read = reads.shift()!
      read.resolve({ items: [read.answer], nextCursor: null })
      // A read taken across a save is read again; a card with unsaved edits
      // keeps its painted item.
      if (read.writes === writes && !dirty(w)) {
        const answer = read.answer.draft!
        w.painted = { title: answer.title, year: answer.year }
        w.typed = { ...w.painted }
      }
    },
  },
}

/** Columns of the issue this family has no event for, and why. */
const NOT_IN_FAMILY: Record<string, string> = {
  autosave: 'the card saves only by Save draft',
  reload: 'covered by the reload exit',
}

/** The save the card sent carries exactly what was typed when Save was pressed. */
function expectSent(w: World, save: HeldSave) {
  const edit = save.edit as Partial<Draft>
  expect({ title: edit.title, year: edit.year }, `${w.trace.join(' ')}: the save sends the submitted draft`).toEqual(w.submitted)
}

function type(w: World, field: Field, value: string) {
  const control = input(field)
  control.value = value
  control.dispatchEvent(new Event('input'))
  w.typed = { ...w.typed, [field]: value }
}

/** A save answered with `incoming`: fields typed since Save keep their text. */
function settleSave(w: World, incoming: Draft, refused: boolean) {
  const submitted = w.submitted!
  const next = { ...incoming }
  for (const field of FIELDS) if (w.typed[field] !== submitted[field]) next[field] = w.typed[field]
  w.painted = incoming
  w.typed = next
  w.submitted = null
  w.failed = refused
  w.saved = refused ? null : incoming
}

async function check(w: World, after: string) {
  await flush()
  const o: Observed = { shown: shown(), server: server.draft, status: statusText(), error: errorShown() }
  expect(o.shown, `${after}: the card shows what was typed`).toEqual(w.typed)
  const row = STATUS_CLAIMS[o.status]
  expect(row, `${after}: status "${o.status}" is not in the status table`).toBeDefined()
  expect(row!.holds(o, w), `${after}: "${o.status}" claims ${row!.claim}`).toBe(true)
  expect(o.error, `${after}: a failed save says so`).toBe(w.failed)
  for (const [name, exit] of Object.entries(EXITS)) {
    const guards = await exit.guards()
    const expected = exit.expected(w)
    if (guards === expected) continue
    const known = !!exit.gap && !w.strict.has(exit.gap.issue) && expected && !guards
    expect(known, `${after}: ${name}: ${exit.rule} (expected ${expected}, guards ${guards})`).toBe(true)
  }
}

async function runOrder(next: (w: World, step: number) => EventName | null, strict: string[] = []): Promise<World> {
  const w: World = { typed: { ...server.draft }, painted: { ...server.draft }, submitted: null, failed: false, saved: null, words: 0, trace: [], strict: new Set(strict) }
  presentProcessingQueue({ owner, host: el, folders: [], docTypes: [], api: api() })
  await flush()
  await EVENTS.read.run(w)
  await check(w, 'open')
  for (let step = 1; ; step++) {
    const name = next(w, step)
    if (!name) break
    w.trace.push(name)
    expect(EVENTS[name].when(w), `${w.trace.join(' ')}: ${name} is not possible here`).toBe(true)
    await EVENTS[name].run(w)
    await check(w, w.trace.join(' '))
  }
  return w
}

const fixed = (order: readonly EventName[]) => (_w: World, step: number) => order[step - 1] ?? null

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
  ['edit', 5], ['edit-year', 2], ['cancel', 1], ['save', 4], ['save-lands', 4],
  ['save-fails', 1], ['remote', 1], ['refresh', 2], ['read', 3],
]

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
const ORDERS = 40
const LENGTH = 12

afterEach(() => {
  resetRouteSurfaceForTests()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

function setup() {
  server = { revision: 1, draft: { title: 'paper', year: '' } }
  saves = []
  reads = []
  writes = 0
  confirms = 0
  owner = { isCurrent: () => true }
  el = document.createElement('div')
  document.body.appendChild(el)
  vi.stubGlobal('prksConfirmUnsavedRouteLeave', async () => {
    confirms += 1
    return false
  })
}

/**
 * An open defect's sequence. It MUST fail with exactly `failure` until the
 * fix lands; a pass, or any other error, fails the test.
 */
function knownDefect(name: string, failure: RegExp, run: () => Promise<unknown>) {
  it(name, async () => {
    await expect(run()).rejects.toThrow(failure)
  })
}

describe('Processing card tables', () => {
  it('cover every column of the issue with an event, an exit or a reason', () => {
    const columns = new Set([...Object.values(EVENTS).map((event) => event.column), ...Object.keys(NOT_IN_FAMILY)])
    expect([...columns].sort()).toEqual(['acknowledged', 'autosave', 'cancel', 'conflict', 'dirty', 'owner replacement', 'reload'])
    expect(new Set(WEIGHTS.map(([name]) => name))).toEqual(new Set(Object.keys(EVENTS)))
  })
})

describe('Processing card defect sequences', () => {
  // #621: a reload or tab close drops unsaved card edits without a warning.
  // Expected to fail until #621 lands.
  knownDefect('#621 guards unsaved card edits on reload and tab close',
    /^edit: reload: reload or tab close warns or keeps a draft \(expected true, guards false\)/,
    () => {
      setup()
      return runOrder(fixed(['edit', 'edit-year']), ['#621'])
    })

  it('claims no save on a pristine card or after an unsaved edit is typed back', async () => {
    setup()
    await runOrder(fixed(['edit', 'edit-year', 'cancel', 'refresh', 'read', 'edit', 'cancel']))
  })

  it('sends the typed title, stores it on the server and keeps it shown', async () => {
    setup()
    const w = await runOrder(fixed(['edit', 'save', 'save-lands']))
    expect(server.draft.title).toBe('paper w1')
    expect(w.typed.title).toBe('paper w1')
    expect(shown().title).toBe('paper w1')
    expect(statusText()).toBe('Draft saved.')
  })

  it('keeps edits typed while a save is in flight, and a refusal says so', async () => {
    setup()
    const w = await runOrder(fixed(['edit', 'save', 'edit-year', 'remote', 'save-lands']))
    expect(w.failed).toBe(true)
    expect(w.typed.year).not.toBe('')
  })
})

describe('Processing card generated orders', () => {
  for (let i = 0; i < ORDERS; i++) {
    it(`seed ${SEED + i}`, async () => {
      setup()
      await runOrder(generated(SEED + i, LENGTH))
    })
  }
})
