/**
 * Generated event orders for the Playlist edit form (#1517, #400, #1584). The
 * real Playlist detail route, its intents and leave guard, the TabContext, the
 * canonical leave preflight (`tab-leave.js`) and the right-panel Edit / Done
 * handler (`ui.js`) run against a Playlist double whose saves and reads answer only
 * when an event lets them.
 *
 * STATUS_CLAIMS says what each form status text claims and the evidence it
 * needs; EXITS says how each way of leaving must treat unsaved edits; EVENTS
 * says when each event may happen. Every generated order checks all three
 * after every step; panel Done and reload are events, checked against their
 * exit rule when they happen. The form saves only by Save: there is no
 * autosave, so "dirty" means the form differs from what Edit opened on.
 */
import '../../../../frontend/js/research-links.js'
import { nextTick } from 'vue'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import ownerResourceSource from '../../../../frontend/js/owner-resource.js?raw'
import tabContextSource from '../../../../frontend/js/tab-context.js?raw'
import tabLeaveSource from '../../../../frontend/js/tab-leave.js?raw'
import uiSource from '../../../../frontend/js/ui.js?raw'
import noteSaveSource from '../../../../frontend/js/note-save.js?raw'
import { registerPageLeaveGuardBridge, resetPageLeaveGuardForTests } from '../../lifecycle/page-leave-guard'
import { resetRouteSurfaceForTests } from '../../route-surface/lifecycle'
import { registerPlaylistsBridge, presentPlaylistDetail } from './session'

const FIELDS = ['title', 'description'] as const
type Field = (typeof FIELDS)[number]
type Draft = Record<Field, string>

type Ctx = {
  tabId: string
  generation: number
  root: HTMLElement
  ui: { playlistEditing: boolean; playlistStale?: string | null; playlistRename?: Record<string, boolean> }
  beginRoute: (route: { name: string; params: { playlistId: string } }) => number
  setEntity: (type: string, value: unknown) => void
  getEntity: (type: string) => Playlist | null
  isCurrent: (generation: number) => boolean
}

type W = Record<string, unknown> & {
  eval: (code: string) => void
  prksMountTabContext: (tabId: string, host: HTMLElement) => void
  prksGetTabContext: (tabId: string) => Ctx
  prksDestroyAllTabContexts: () => void
  prksBindPlaylistSummaryEditBtn: () => void
  prksTabContextOwnsEntityRoute: (ctx: Ctx, generation: number, type: string, id: string, route: string) => boolean
  prksTabLeave: { assessOwner: (ctx: Ctx, destination: string | null) => Promise<{ status?: string } | null | undefined> }
}
const win = window as unknown as W

const ID = 'PL-1'

type Playlist = { id: string; title: string; description: string; original_url: string; items: never[] }
type Deferred<T> = { resolve: (value: T) => void; reject: (error: unknown) => void }
type HeldSave = Deferred<unknown> & { changes: Partial<Draft>; base: Record<string, { value: string; revision: number }> }
type HeldRead = Deferred<Playlist | null> & { answer: Playlist }

/* ---- the server double ---- */

let server: { draft: Draft; revision: Record<Field, number> }
let saves: HeldSave[]
let reads: HeldRead[]

function serverPlaylist(): Playlist {
  return { id: ID, ...server.draft, original_url: '', items: [] }
}

/* ---- the page ---- */

let ctx: Ctx
let confirms: number
/** The answer of the unsaved-changes confirmation: Discard changes when true, else Keep editing. */
let discard: boolean

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

function control(field: Field): HTMLInputElement | null {
  return ctx.root.querySelector<HTMLInputElement>(field === 'title' ? '#prks-playlist-edit-title' : '#prks-playlist-edit-desc')
}

const formOpen = () => control('title') !== null
const formLocked = () => !!control('title')?.readOnly

function shown(): Draft {
  return { title: control('title')!.value, description: control('description')!.value }
}

function statusText(): string {
  return (ctx.root.querySelector('#prks-playlist-edit-status [data-prks-edit-status-message]')?.textContent ?? '').trim()
}

function heading(): string {
  return (ctx.root.querySelector('h1, h2')?.textContent ?? '').trim()
}

/** The classic painter `renderPlaylistDetail` (`playlists.js`): the route as the owner holds it. */
function renderPlaylistDetail(owner: Ctx, playlist: Playlist | null, container: HTMLElement) {
  if (playlist) owner.setEntity('playlist', playlist)
  presentPlaylistDetail({
    owner,
    host: container,
    playlist,
    playlistId: ID,
    editing: !!owner.ui.playlistEditing,
    renaming: owner.ui.playlistRename,
    generation: owner.generation,
  })
}

/** `prksReloadPlaylistDetail` (`playlists.js`): a read that paints only while its route still owns the page. */
function reloadPlaylistDetail(owner: Ctx, playlistId: string): Promise<Playlist | null> {
  const generation = owner.generation
  return new Promise<Playlist | null>((resolve, reject) => {
    reads.push({ answer: serverPlaylist(), resolve, reject })
  }).then((fresh) => {
    if (!fresh || !win.prksTabContextOwnsEntityRoute(owner, generation, 'playlist', playlistId, 'playlist-detail')) return null
    renderPlaylistDetail(owner, fresh, owner.root)
    return fresh
  })
}

/* ---- the model ---- */

type World = {
  /** The page's last painted Playlist. */
  painted: Draft
  /** Edit is open for this session. */
  editing: boolean
  /** What Edit opened on: the form's baseline. */
  baseline: Draft
  /** The revision of each field Edit pinned: the server still held what the form showed. */
  pin: Partial<Record<Field, number>>
  /** What the user typed: the form must keep showing it. */
  typed: Draft
  /** Typed when Save was pressed, until that save answers. */
  submitted: Draft | null
  /** Typed at the last Save press: the form's status speaks of that press until the next. */
  pressed: Draft | null
  words: number
  trace: EventName[]
}

const same = (a: Draft, b: Draft) => FIELDS.every((field) => a[field] === b[field])
/** A Save in flight sends what the form shows: the user chose to keep it, so leaving does not ask. */
const dirty = (w: World) =>
  w.editing && !same(w.typed, w.baseline) && !(saves.length > 0 && w.submitted && same(w.typed, w.submitted))

type Observed = { shown: Draft; status: string }

const CHANGED_ELSEWHERE =
  'This playlist changed in another tab or on another device after you started editing. Cancel and edit it again to see the current version.'

/** Form status table: each text, its claim and the evidence it needs. */
const STATUS_CLAIMS: Record<string, { claim: string; holds: (o: Observed, w: World) => boolean }> = {
  '': { claim: 'nothing', holds: () => true },
  'Could not save this playlist.': {
    claim: 'the last Save sent changes the server does not hold',
    holds: (_o, w) => !!w.pressed && FIELDS.some((field) => w.pressed![field] !== w.baseline[field] && server.draft[field] !== w.pressed![field]),
  },
  [CHANGED_ELSEWHERE]: {
    claim: 'a field the last Save changed was saved elsewhere since the form showed it',
    holds: (_o, w) => !!w.pressed && FIELDS.some((field) => w.pressed![field] !== w.baseline[field] && server.draft[field] !== w.baseline[field]),
  },
}

/** What one way of leaving did: the prompts it showed, its answer (null when the user left) and the form afterwards. */
type Outcome = { prompts: number; answer: string | null; draft: Draft | null }

type Exit = {
  rule: string
  /** Leaves this way once; a prompt answers Keep editing, or Stay on the page. */
  probe: () => Promise<Outcome>
  accepts: (o: Outcome, w: World) => boolean
}

const kept = (o: Outcome, w: World) => o.draft !== null && same(o.draft, w.typed)

/**
 * Exit table: how each way of leaving treats the form. Each MUST protect
 * exactly a dirty form. Checking in-app leave never leaves: its
 * confirmation answers Keep editing.
 */
const EXITS: Record<string, Exit> = {
  navigate: {
    rule: 'in-app leave asks before discarding',
    probe: async () => {
      const before = confirms
      const answer = await win.prksTabLeave.assessOwner(ctx, '#/folders')
      return { prompts: confirms - before, answer: answer == null ? null : String(answer.status), draft: formOpen() ? shown() : null }
    },
    accepts: (o, w) => dirty(w)
      ? o.prompts === 1 && o.answer === 'rejected-unsaved-edit' && kept(o, w)
      : o.prompts === 0 && o.answer === null,
  },
}

/** Right-panel Done ends editing: a dirty form MUST ask first, as the Person profile's Done does. */
const DONE: Exit = {
  rule: 'panel Done asks before discarding',
  probe: async () => {
    const before = confirms
    ctx.root.ownerDocument.getElementById('prks-playlist-edit-btn')!.click()
    await flush()
    return { prompts: confirms - before, answer: formOpen() ? 'stayed' : null, draft: formOpen() ? shown() : null }
  },
  accepts: (o, w) => dirty(w)
    ? o.prompts === 1 && o.answer === 'stayed' && kept(o, w)
    : o.prompts === 0 && o.answer === null,
}

/**
 * Reload or tab close: a dirty form MUST be warned about (the user stays) or
 * come back in the reopened page. Checked as an event, because an unwarned
 * reload replaces the page.
 */
const RELOAD: Exit = {
  rule: 'reload or tab close warns, or the reopened form keeps the draft',
  probe: async () => {
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    if (event.defaultPrevented) return { prompts: 1, answer: 'stayed', draft: shown() }
    window.dispatchEvent(new Event('pagehide'))
    await openPage()
    return { prompts: 0, answer: null, draft: formOpen() ? shown() : null }
  },
  accepts: (o, w) => dirty(w)
    ? kept(o, w) && ((o.prompts === 1 && o.answer === 'stayed') || (o.prompts === 0 && o.answer === null))
    : o.prompts === 0 && o.answer === null,
}

function checkExit(name: string, exit: Exit, w: World, o: Outcome, after: string) {
  expect(exit.accepts(o, w), `${after}: ${name}: ${exit.rule}; dirty ${dirty(w)}, showed ${JSON.stringify(o)}`).toBe(true)
}

type EventName =
  | 'open-edit' | 'edit' | 'edit-description' | 'type-back' | 'cancel' | 'done' | 'save' | 'save-lands'
  | 'save-conflicts' | 'save-fails' | 'remote' | 'refresh' | 'read' | 'reload'

/** Each event names the issue's column it exercises. */
const EVENTS: Record<EventName, { column: string; when: (w: World) => boolean; run: (w: World) => Promise<void> | void }> = {
  'open-edit': {
    column: 'dirty',
    // The panel's Edit; a stale mark sends it through a reread instead.
    when: (w) => !w.editing && !formOpen() && !ctx.ui.playlistStale,
    run: (w) => {
      ctx.root.ownerDocument.getElementById('prks-playlist-edit-btn')!.click()
      w.editing = true
      w.baseline = { ...w.painted }
      w.pin = {}
      for (const field of FIELDS) if (server.draft[field] === w.painted[field]) w.pin[field] = server.revision[field]
      w.pressed = null
      w.typed = { ...w.painted }
    },
  },
  edit: { column: 'dirty', when: (w) => w.editing && !formLocked(), run: (w) => type(w, 'title', w.typed.title + ' w' + ++w.words) },
  'edit-description': {
    column: 'dirty',
    when: (w) => w.editing && !formLocked(),
    run: (w) => type(w, 'description', w.typed.description + ' d' + ++w.words),
  },
  'type-back': {
    column: 'cancel',
    // The user types what Edit opened on back: A -> B -> A.
    when: (w) => dirty(w) && !formLocked(),
    run: (w) => { for (const field of FIELDS) type(w, field, w.baseline[field]) },
  },
  cancel: {
    column: 'cancel',
    // The form's own Cancel discards on purpose.
    when: (w) => w.editing && !formLocked(),
    run: (w) => {
      ctx.root.querySelector<HTMLButtonElement>('#prks-playlist-edit-cancel')!.click()
      w.editing = false
    },
  },
  done: {
    column: 'cancel',
    when: (w) => w.editing && !formLocked(),
    run: async (w) => {
      const outcome = await DONE.probe()
      checkExit('done', DONE, w, outcome, w.trace.join(' '))
      if (outcome.answer === null) w.editing = false
    },
  },
  save: {
    column: 'acknowledged',
    when: (w) => w.editing && !formLocked(),
    run: (w) => {
      w.pressed = { ...w.typed }
      ctx.root.querySelector<HTMLButtonElement>('#prks-playlist-edit-save')!.click()
      // A clean form has nothing to send: Save just ends the session.
      if (dirty(w)) w.submitted = { ...w.typed }
      else w.editing = false
    },
  },
  'save-lands': {
    column: 'acknowledged',
    // The server accepts every field of the save.
    when: () => saves.length > 0 && refused(saves[0]!).length === 0,
    run: (w) => {
      const save = saves.shift()!
      expectSent(w, save)
      apply(save)
      save.resolve({})
      // The session ends; the form goes once the reread paints.
      w.submitted = null
      w.editing = false
    },
  },
  'save-conflicts': {
    column: 'conflict',
    // The write is queued, one row per field, and the server refuses the fields
    // that moved past their pinned revision. It applies the others.
    when: () => saves.length > 0 && refused(saves[0]!).length > 0,
    run: (w) => {
      const save = saves.shift()!
      expectSent(w, save)
      apply(save)
      save.resolve({})
      w.submitted = null
      w.editing = false
    },
  },
  'save-fails': {
    column: 'acknowledged',
    when: () => saves.length > 0,
    run: (w) => {
      const save = saves.shift()!
      expectSent(w, save)
      save.reject(new Error(''))
      w.submitted = null
    },
  },
  remote: {
    column: 'conflict',
    // Another tab saves this Playlist's title.
    when: () => true,
    run: (w) => {
      server.draft.title += ' r' + ++w.words
      server.revision.title += 1
    },
  },
  refresh: {
    column: 'owner replacement',
    // A reread of this Playlist, as an item action or a sync refresh starts.
    when: () => reads.length === 0,
    run: () => { void reloadPlaylistDetail(ctx, ID) },
  },
  read: {
    column: 'owner replacement',
    when: () => reads.length > 0,
    run: (w) => {
      const read = reads.shift()!
      read.resolve(read.answer)
      w.painted = { title: read.answer.title, description: read.answer.description }
    },
  },
  reload: {
    column: 'reload',
    // Not while a save is in flight: whether it lands is the server's.
    when: () => saves.length === 0,
    run: async (w) => {
      const outcome = await RELOAD.probe()
      checkExit('reload', RELOAD, w, outcome, w.trace.join(' '))
      if (outcome.answer === null) {
        w.painted = { ...server.draft }
        w.editing = false
        w.submitted = null
      }
    },
  },
}

/** Columns of the issue this family has no event for, and why. */
const NOT_IN_FAMILY: Record<string, string> = {
  autosave: 'the form saves only by Save',
}

/** Every field the save changes is measured on the revision the server holds now. */
/**
 * The fields the server refuses. Each field is its own SET_PLAYLIST_FIELD
 * row, and `apply_field_operation` refuses one only when its base revision
 * is older than the field's and the value differs from what the field holds.
 */
function refused(save: HeldSave): Field[] {
  return (Object.keys(save.changes) as Field[]).filter((field) =>
    save.base[field]!.revision < server.revision[field] && save.changes[field] !== server.draft[field])
}

/** The server applies each field it does not refuse. */
function apply(save: HeldSave) {
  const refusedFields = refused(save)
  for (const field of Object.keys(save.changes) as Field[]) {
    if (refusedFields.includes(field) || save.changes[field] === server.draft[field]) continue
    server.draft[field] = save.changes[field]!
    server.revision[field] += 1
  }
}

/** The save carries exactly the fields typed differently from what Edit opened on, measured on its pin. */
function expectSent(w: World, save: HeldSave) {
  const want: Partial<Draft> = {}
  for (const field of FIELDS) if (w.submitted![field] !== w.baseline[field]) want[field] = w.submitted![field]
  expect(save.changes, `${w.trace.join(' ')}: the save sends the submitted changes`).toEqual(want)
  for (const field of Object.keys(want)) {
    expect(save.base[field]?.value, `${w.trace.join(' ')}: ${field} is measured on what the form showed`).toBe(w.baseline[field as Field])
    expect(save.base[field]?.revision, `${w.trace.join(' ')}: ${field} is measured on the revision Edit pinned`).toBe(w.pin[field as Field])
  }
}

function type(w: World, field: Field, value: string) {
  const el = control(field)!
  el.value = value
  el.dispatchEvent(new Event('input'))
  w.typed = { ...w.typed, [field]: value }
}

async function check(w: World, after: string) {
  await flush()
  if (w.editing) {
    expect(formOpen(), `${after}: the form stays open while editing`).toBe(true)
    const o: Observed = { shown: shown(), status: statusText() }
    expect(o.shown, `${after}: the form shows what was typed`).toEqual(w.typed)
    const row = STATUS_CLAIMS[o.status]
    expect(row, `${after}: status "${o.status}" is not in the status table`).toBeDefined()
    expect(row!.holds(o, w), `${after}: "${o.status}" claims ${row!.claim}`).toBe(true)
  } else {
    // A saved session's form waits, locked, for the reread that closes it.
    if (formOpen()) expect(formLocked(), `${after}: a finished session's form takes no typing`).toBe(true)
    expect(heading(), `${after}: the page shows the painted title`).toContain(w.painted.title)
  }
  for (const [name, exit] of Object.entries(EXITS)) checkExit(name, exit, w, await exit.probe(), after)
}

async function runOrder(next: (w: World, step: number) => EventName | null): Promise<World> {
  const painted = { ...server.draft }
  const w: World = { painted, editing: false, baseline: { ...painted }, pin: {}, typed: { ...painted }, submitted: null, pressed: null, words: 0, trace: [] }
  await openPage()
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

/** A new page: a new TabContext opens the Playlist route from the server and the panel holds Edit. */
async function openPage() {
  resetRouteSurfaceForTests()
  win.prksDestroyAllTabContexts()
  reads = []
  document.body.innerHTML = '<div id="host"></div><div id="panel-content"><button type="button" id="prks-playlist-edit-btn">Edit</button></div>'
  win.prksMountTabContext('tab-1', document.getElementById('host')!)
  ctx = win.prksGetTabContext('tab-1')
  ctx.beginRoute({ name: 'playlist-detail', params: { playlistId: ID } })
  ctx.ui.playlistEditing = false
  renderPlaylistDetail(ctx, serverPlaylist(), ctx.root)
  win.prksBindPlaylistSummaryEditBtn()
  await flush()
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
  ['open-edit', 4], ['edit', 5], ['edit-description', 2], ['type-back', 1], ['cancel', 1], ['done', 1],
  ['save', 4], ['save-lands', 4], ['save-conflicts', 2], ['save-fails', 1], ['remote', 1], ['refresh', 2], ['read', 3], ['reload', 1],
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

/* ---- lifecycle ---- */

beforeAll(() => {
  win.prksWorkspaceSnapshot = () => ({ focusedTabId: 'tab-1', mainTabId: 'tab-1', tabs: [] })
  win.eval(ownerResourceSource)
  win.eval(tabContextSource)
  win.eval(tabLeaveSource)
  win.eval(noteSaveSource)
  win.eval(uiSource)
  registerPlaylistsBridge(window)
  registerPageLeaveGuardBridge(window)
  // The right panel itself is not under test; the page repaints through the classic painter.
  win.updatePanelContent = () => undefined
  win.prksRefreshPlaylistDetailMain = (owner: Ctx) => renderPlaylistDetail(owner, owner.getEntity('playlist'), owner.root)
  win.renderPlaylistDetail = renderPlaylistDetail
  win.prksReloadPlaylistDetail = reloadPlaylistDetail
  win.prksConfirmUnsavedRouteLeave = async () => {
    confirms += 1
    return discard
  }
  /* Edit pins each shown field the server still holds, at its revision. */
  win.prksPinPlaylistEdit = async (_id: string, shownFields: Record<string, string>) => {
    const pinned: Record<string, { value: string; revision: number }> = {}
    for (const field of FIELDS) {
      if (shownFields[field] === server.draft[field]) pinned[field] = { value: server.draft[field], revision: server.revision[field] }
    }
    pinned.original_url = { value: '', revision: 1 }
    return pinned
  }
  win.updatePlaylist = (_id: string, changes: Partial<Draft>, options: { base: HeldSave['base'] }) =>
    new Promise((resolve, reject) => { saves.push({ changes: { ...changes }, base: options.base, resolve, reject }) })
})

beforeEach(() => {
  server = { draft: { title: 'Course', description: 'Lectures' }, revision: { title: 1, description: 1 } }
  saves = []
  reads = []
  confirms = 0
  discard = false
})

afterEach(() => {
  resetPageLeaveGuardForTests()
  resetRouteSurfaceForTests()
  win.prksDestroyAllTabContexts()
  document.body.innerHTML = ''
})

describe('Playlist form tables', () => {
  it('cover every column of the issue with an event, an exit or a reason', () => {
    const columns = new Set([...Object.values(EVENTS).map((event) => event.column), ...Object.keys(NOT_IN_FAMILY)])
    expect([...columns].sort()).toEqual(['acknowledged', 'autosave', 'cancel', 'conflict', 'dirty', 'owner replacement', 'reload'])
    expect(new Set(WEIGHTS.map(([name]) => name))).toEqual(new Set(Object.keys(EVENTS)))
  })
})

describe('Playlist form sequences', () => {
  // #400: the right panel's Done asks before it ends a dirty session; Keep editing keeps the form.
  it('asks before panel Done discards an unsaved edit', () => runOrder(fixed(['open-edit', 'edit', 'done'])))

  /** Edit, type a title and press Save while the pin read Edit started is still held. */
  async function saveWithHeldPin(): Promise<Deferred<unknown>> {
    const pinFromServer = win.prksPinPlaylistEdit as (id: string, shown: Record<string, string>) => Promise<unknown>
    let held!: Deferred<unknown>
    win.prksPinPlaylistEdit = (id: string, shownFields: Record<string, string>) =>
      new Promise((resolve, reject) => { held = { resolve, reject } }).then(() => pinFromServer(id, shownFields))
    try {
      await openPage()
      ctx.root.ownerDocument.getElementById('prks-playlist-edit-btn')!.click()
      await flush()
      control('title')!.value = 'Course kept'
      control('title')!.dispatchEvent(new Event('input'))
      ctx.root.querySelector<HTMLButtonElement>('#prks-playlist-edit-save')!.click()
      await flush()
    } finally {
      win.prksPinPlaylistEdit = pinFromServer
    }
    expect(saves).toHaveLength(0)
    return held
  }

  const unloadWarns = () => {
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  }

  // A pressed Save outlives the route: leaving does not ask, and the write still happens.
  it('queues a Save pressed before the pin read lands when the tab moves on', async () => {
    const held = await saveWithHeldPin()
    expect(unloadWarns()).toBe(true)
    const before = confirms
    expect(await win.prksTabLeave.assessOwner(ctx, '#/folders')).toBeNull()
    expect(confirms - before).toBe(0)
    ctx.beginRoute({ name: 'folders', params: { playlistId: '' } })
    await flush()
    expect(formOpen()).toBe(false)
    expect(unloadWarns()).toBe(true)
    held.resolve(null)
    await flush()
    expect(saves).toHaveLength(1)
    expect(saves[0]!.changes).toEqual({ title: 'Course kept' })
    expect(unloadWarns()).toBe(true)
    saves[0]!.resolve({})
    await flush()
    expect(unloadWarns()).toBe(false)
    expect(heading()).toBe('')
  })

  // Neither Done action may abandon the accepted save.
  it.each(['prks-playlist-edit-btn', 'prks-playlist-toggle-edit'])('queues and shows a pending Save after Done via %s', async (id) => {
    const held = await saveWithHeldPin()
    const before = confirms
    ctx.root.ownerDocument.getElementById(id)!.click()
    await flush()
    expect(confirms - before).toBe(0)
    expect(formOpen()).toBe(false)
    expect(unloadWarns()).toBe(true)
    held.resolve(null)
    await flush()
    expect(saves).toHaveLength(1)
    expect(saves[0]!.changes).toEqual({ title: 'Course kept' })
    server.draft.title = 'Course kept'
    server.revision.title += 1
    saves[0]!.resolve({})
    await flush()
    expect(unloadWarns()).toBe(false)
    expect(reads).toHaveLength(1)
    reads[0]!.resolve(reads[0]!.answer)
    await flush()
    expect(heading()).toContain('Course kept')
    expect(formOpen()).toBe(false)
  })

  it('keeps a new draft when an older save completes after header Done', async () => {
    const held = await saveWithHeldPin()
    const toggle = () => ctx.root.querySelector<HTMLButtonElement>('#prks-playlist-toggle-edit')!.click()
    toggle()
    await flush()
    expect(formOpen()).toBe(false)
    toggle()
    await flush()
    control('title')!.value = 'Next draft'
    control('title')!.dispatchEvent(new Event('input'))
    held.resolve(null)
    await flush()
    expect(saves[0]!.changes).toEqual({ title: 'Course kept' })
    saves[0]!.resolve({})
    await flush()
    expect(formOpen()).toBe(true)
    expect(control('title')!.value).toBe('Next draft')
    expect(unloadWarns()).toBe(true)
  })

  // A new edit session judges its own draft: an older session's pressed Save does not make it clean.
  it('asks about a reopened form that types what an older pressed Save sends', async () => {
    const held = await saveWithHeldPin()
    const edit = ctx.root.ownerDocument.getElementById('prks-playlist-edit-btn')!
    edit.click()
    await flush()
    edit.click()
    await flush()
    expect(formOpen()).toBe(true)
    control('title')!.value = 'Course kept'
    control('title')!.dispatchEvent(new Event('input'))
    await flush()
    const before = confirms
    expect(await win.prksTabLeave.assessOwner(ctx, '#/folders')).toEqual({ status: 'rejected-unsaved-edit', feature: 'playlist-edit' })
    expect(confirms - before).toBe(1)
    held.resolve(null)
    await flush()
  })

  it('writes nothing for a Save the form cancelled before the pin read lands', async () => {
    const held = await saveWithHeldPin()
    expect(unloadWarns()).toBe(true)
    ctx.root.querySelector<HTMLButtonElement>('#prks-playlist-edit-cancel')!.click()
    await flush()
    // The abandoned Save can no longer write: reload and tab close MUST NOT warn about it.
    expect(unloadWarns()).toBe(false)
    // A later session's Cancel MUST NOT revive the cancelled Save.
    ctx.root.ownerDocument.getElementById('prks-playlist-edit-btn')!.click()
    await flush()
    expect(formOpen()).toBe(true)
    ctx.root.querySelector<HTMLButtonElement>('#prks-playlist-edit-cancel')!.click()
    await flush()
    held.resolve(null)
    await flush()
    expect(saves).toHaveLength(0)
    expect(unloadWarns()).toBe(false)
  })

  it('closes a dirty form on panel Done after Discard changes', async () => {
    await runOrder(fixed(['open-edit', 'edit']))
    discard = true
    const before = confirms
    ctx.root.ownerDocument.getElementById('prks-playlist-edit-btn')!.click()
    await flush()
    expect(confirms - before).toBe(1)
    expect(formOpen()).toBe(false)
    expect(ctx.ui.playlistEditing).toBe(false)
    expect(server.draft.title).toBe('Course')
  })

  // #1584: in-app leave asks through the canonical preflight; reload and tab close warn.
  it('asks before in-app leave discards an unsaved edit', () => runOrder(fixed(['open-edit', 'edit'])))

  it('approves in-app leave of a dirty form after Discard changes', async () => {
    await runOrder(fixed(['open-edit', 'edit-description']))
    discard = true
    const before = confirms
    expect(await win.prksTabLeave.assessOwner(ctx, '#/folders')).toBeNull()
    expect(confirms - before).toBe(1)
  })

  // A Save in flight is the user's choice to keep the draft: in-app leave does not ask about it.
  it('leaves without asking while a Save is in flight', async () => {
    await runOrder(fixed(['open-edit', 'edit', 'save']))
    const before = confirms
    expect(await win.prksTabLeave.assessOwner(ctx, '#/folders')).toBeNull()
    expect(confirms - before).toBe(0)
  })

  it('asks again once a Save fails', () => runOrder(fixed(['open-edit', 'edit', 'save', 'save-fails'])))

  it('guards an unsaved edit on reload and tab close', () => runOrder(fixed(['open-edit', 'edit-description', 'reload'])))

  // Every step checks that a clean form leaves, reloads and closes without a prompt.
  it('lets a clean form leave, reload and close without asking', () =>
    runOrder(fixed(['open-edit', 'edit', 'type-back', 'reload'])))

  it('releases the reload warning once the form is saved', () =>
    runOrder(fixed(['open-edit', 'edit', 'save', 'save-lands', 'read', 'reload'])))

  it('closes a clean form on panel Done without asking', () => runOrder(fixed(['open-edit', 'edit', 'type-back', 'done'])))

  it('saves the typed title on its pin and repaints it once the reread lands', async () => {
    await runOrder(fixed(['open-edit', 'edit', 'save', 'save-lands', 'read']))
    expect(server.draft.title).toBe('Course w1')
    expect(formOpen()).toBe(false)
  })

  it('lets the server refuse a title saved elsewhere after Edit pinned it', async () => {
    const w = await runOrder(fixed(['open-edit', 'edit', 'remote', 'save', 'save-conflicts', 'read']))
    expect(server.draft.title).toBe('Course r2')
    expect(server.revision.title).toBe(2)
    expect(w.painted.title).toBe('Course r2')
  })

  it('applies the description and refuses only the title saved elsewhere after Edit pinned it', async () => {
    const w = await runOrder(fixed(['open-edit', 'edit', 'edit-description', 'remote', 'save', 'save-conflicts', 'read']))
    expect(server.draft).toEqual({ title: 'Course r3', description: 'Lectures d2' })
    expect(server.revision).toEqual({ title: 2, description: 2 })
    expect(w.painted).toEqual(server.draft)
  })

  it('keeps the draft through a failed save and a reread while editing', () =>
    runOrder(fixed(['open-edit', 'edit', 'save', 'save-fails', 'remote', 'refresh', 'read', 'edit-description'])))

  it('refuses a title saved elsewhere before the form showed it, and Cancel rereads it', async () => {
    await runOrder(fixed(['remote', 'open-edit', 'edit', 'save', 'cancel', 'read', 'open-edit']))
    expect(heading()).toContain(server.draft.title)
  })
})

describe('Playlist form generated orders', () => {
  for (let i = 0; i < ORDERS; i++) {
    it(`seed ${SEED + i}`, async () => {
      await runOrder(generated(SEED + i, LENGTH))
    })
  }
})
