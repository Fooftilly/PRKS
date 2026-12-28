/**
 * Generated event orders for the Work Edit Metadata editor (#1517). The real
 * `ui.js` metadata session and the Vue editor run in a real TabContext: the
 * user types into the editor's fields, in-app leave asks
 * `prksAssessWorkMetadataLeave`, and a same-Work refresh retains the session
 * as the Work route does.
 *
 * EXITS says how each way of leaving must treat unsaved edits; EVENTS says
 * when each event may happen. Every generated order checks both after every
 * step; a reload is an event, checked against its exit rule when it happens. Saving is outside this family's orders: the per-section Saves go
 * through the durable Work field queue, which has its own tests.
 */
import { nextTick } from 'vue'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import ownerResourceSource from '../../../../frontend/js/owner-resource.js?raw'
import tabContextSource from '../../../../frontend/js/tab-context.js?raw'
import uiSource from '../../../../frontend/js/ui.js?raw'
import noteSaveSource from '../../../../frontend/js/note-save.js?raw'
import editorBaseSource from '../../../../frontend/js/editor-base.js?raw'
import metadataEditorSource from '../../../../frontend/js/work-metadata-editor.js?raw'
import sourceEditorSource from '../../../../frontend/js/work-source-editor.js?raw'
import { registerWorkMetadataEditorBridge, resetWorkMetadataEditorForTests } from './metadata-session'
import { pageLeaveGuard, registerPageLeaveGuardBridge, resetPageLeaveGuardForTests } from '../../lifecycle/page-leave-guard'

const FIELDS = ['title', 'year'] as const
type Field = (typeof FIELDS)[number]
type Fields = Record<Field, string>

type Retained = { draft: unknown; baseline: unknown; session: number; workId: string | null }

type Ctx = {
  tabId: string
  generation: number
  ui: {
    workDetailsMode: string
    rightPanelTab: string
    workMetaDraft: (Fields & Record<string, string>) | null
    workMetaBaseline: Record<string, string> | null
    workMetaDraftWorkId: string | null
    workMetaEditSession: number
  }
  route: { name: string; params: { workId: string } } | null
  lastResolvedRoute: { name: string; params: { workId: string } } | null
  setEntity: (type: string, value: unknown) => void
  beginRoute: (route: { name: string; params: { workId: string } }) => number
}

type W = Record<string, unknown> & {
  eval: (code: string) => void
  prksMountTabContext: (tabId: string, host: HTMLElement) => void
  prksGetTabContext: (tabId: string) => Ctx
  prksDestroyAllTabContexts: () => void
  prksBeginWorkMetaSession: (ctx: Ctx, work: unknown) => void
  prksRetainWorkMetaEditAcrossRefresh: (ctx: Ctx, keep: boolean, saved: Retained) => void
  prksVuePresentWorkMetadataEditor: (ctx: Ctx, sourceKind: string) => boolean
  prksAssessWorkMetadataLeave: (ctx: Ctx) => unknown
}
const win = window as unknown as W

const WORK = 'work-a'
let server: Fields
let ctx: Ctx
let confirms: number

function work() {
  return { id: WORK, ...server, status: 'Not Started', doc_type: 'article', private_notes: '', source_url: '' }
}

function panel(): HTMLElement {
  return document.getElementById('panel-content')!
}

/** The Work route paints the panel and its editor for this owner generation. */
async function paint() {
  panel().dataset.prksOwnerGeneration = String(ctx.generation)
  panel().innerHTML = '<div data-prks-role="work-metadata-editor-anchor"></div>'
  expect(win.prksVuePresentWorkMetadataEditor(ctx, 'pdf')).toBe(true)
  await nextTick()
}

function input(field: Field): HTMLInputElement {
  return panel().querySelector<HTMLInputElement>(`#meta-${field}`)!
}

/* ---- the model ---- */

type World = {
  /** What the form shows and the user typed. */
  typed: Fields
  /** The form's baseline: the Work as the edit session opened it. */
  baseline: Fields
  words: number
  trace: EventName[]
  strict: Set<string>
}

const same = (a: Fields, b: Fields) => FIELDS.every((field) => a[field] === b[field])
const dirty = (w: World) => !same(w.typed, w.baseline)

/**
 * What one way of leaving did: the prompts it showed, its answer (null when
 * the user left) and the form's fields afterwards.
 */
type Outcome = { prompts: number; answer: string | null; draft: Fields }

type Exit = {
  rule: string
  /** Leaves this way once; a prompt answers Keep editing, or Stay on the page. */
  probe: () => Promise<Outcome>
  accepts: (o: Outcome, w: World) => boolean
  /** An open defect: what master shows instead. Generated orders accept it; its own sequence does not. */
  gap?: { issue: string; shows: (o: Outcome, w: World) => boolean }
}

function formFields(): Fields {
  return { title: input('title').value, year: input('year').value }
}

/**
 * Exit table. Each way of leaving MUST protect exactly a dirty form. A check
 * of in-app leave never leaves: its confirmation answers Keep editing.
 */
const EXITS: Record<string, Exit> = {
  navigate: {
    rule: 'in-app leave asks before discarding',
    probe: async () => {
      const before = confirms
      const answer = (await win.prksAssessWorkMetadataLeave(ctx)) as { status?: string } | null | undefined
      const draft = ctx.ui.workMetaDraft!
      return { prompts: confirms - before, answer: answer == null ? null : String(answer.status), draft: { title: draft.title, year: draft.year } }
    },
    accepts: (o, w) => dirty(w)
      ? o.prompts === 1 && o.answer === 'rejected-unsaved-edit' && same(o.draft, w.typed)
      : o.prompts === 0 && o.answer === null && same(o.draft, w.typed),
  },
}

/**
 * Reload or tab close: a dirty form MUST be warned about (the user stays) or
 * come back in the reopened form; #590 chose the warning. Checked as an
 * event, because an unwarned reload replaces the page.
 */
const RELOAD: Exit = {
  rule: 'reload or tab close warns, or the reopened form keeps the draft',
  probe: async () => {
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    if (event.defaultPrevented) return { prompts: 1, answer: 'stayed', draft: formFields() }
    window.dispatchEvent(new Event('pagehide'))
    resetWorkMetadataEditorForTests()
    win.prksDestroyAllTabContexts()
    openPage()
    // The user opens Edit metadata again.
    win.prksBeginWorkMetaSession(ctx, work())
    await paint()
    return { prompts: 0, answer: null, draft: formFields() }
  },
  accepts: (o, w) => dirty(w)
    ? same(o.draft, w.typed) && ((o.prompts === 1 && o.answer === 'stayed') || (o.prompts === 0 && o.answer === null))
    : o.prompts === 0 && o.answer === null && same(o.draft, server),
}

type EventName = 'edit' | 'edit-year' | 'cancel' | 'remote' | 'owner-replaced' | 'reload'

/** Each event names the issue's column it exercises. */
const EVENTS: Record<EventName, { column: string; when: (w: World) => boolean; run: (w: World) => Promise<void> | void }> = {
  edit: { column: 'dirty', when: () => true, run: (w) => type(w, 'title', w.typed.title + ' w' + ++w.words) },
  'edit-year': { column: 'dirty', when: () => true, run: (w) => type(w, 'year', String(1900 + ++w.words)) },
  cancel: {
    column: 'cancel',
    // The user types the baseline back.
    when: (w) => dirty(w),
    run: (w) => { for (const field of FIELDS) type(w, field, w.baseline[field]) },
  },
  remote: {
    column: 'conflict',
    // Another tab saves a new year; the next refresh brings it.
    when: () => true,
    run: (w) => { server = { ...server, year: String(2000 + ++w.words) } },
  },
  'owner-replaced': {
    column: 'owner replacement',
    // A same-Work refresh: a new route generation keeps the open form and its draft.
    when: () => true,
    run: async () => {
      const saved: Retained = {
        draft: ctx.ui.workMetaDraft,
        baseline: ctx.ui.workMetaBaseline,
        session: ctx.ui.workMetaEditSession,
        workId: ctx.ui.workMetaDraftWorkId,
      }
      ctx.beginRoute({ name: 'work', params: { workId: WORK } })
      ctx.lastResolvedRoute = { name: 'work', params: { workId: WORK } }
      win.prksRetainWorkMetaEditAcrossRefresh(ctx, true, saved)
      ctx.setEntity('work', work())
      await paint()
    },
  },
  reload: {
    column: 'reload',
    when: () => true,
    run: async (w) => {
      const outcome = await RELOAD.probe()
      checkExit('reload', RELOAD, w, outcome)
      // A new page opens a new session on the Work as the server now has it.
      if (outcome.answer === null) {
        w.baseline = { ...server }
        w.typed = outcome.draft
      }
    },
  },
}

/** Columns of the issue this family has no event for, and why. */
const NOT_IN_FAMILY: Record<string, string> = {
  autosave: 'the form saves only by its per-section Save buttons',
  acknowledged: 'saves go through the durable Work field queue, tested on their own',
}

function type(w: World, field: Field, value: string) {
  const control = input(field)
  control.value = value
  control.dispatchEvent(new Event('input'))
  w.typed = { ...w.typed, [field]: value }
}

function checkExit(name: string, exit: Exit, w: World, o: Outcome) {
  if (exit.accepts(o, w)) return
  const known = !!exit.gap && !w.strict.has(exit.gap.issue) && exit.gap.shows(o, w)
  expect(known, `${w.trace.join(' ') || 'open'}: ${name}: ${exit.rule}; dirty ${dirty(w)}, showed ${JSON.stringify(o)}`).toBe(true)
}

async function check(w: World) {
  await nextTick()
  const after = w.trace.join(' ') || 'open'
  const draft = ctx.ui.workMetaDraft!
  expect({ title: draft.title, year: draft.year }, `${after}: the session draft holds what was typed`).toEqual(w.typed)
  expect({ title: input('title').value, year: input('year').value }, `${after}: the form shows it`).toEqual(w.typed)
  for (const [name, exit] of Object.entries(EXITS)) checkExit(name, exit, w, await exit.probe())
}

async function runOrder(next: (w: World, step: number) => EventName | null, strict: string[] = []): Promise<World> {
  const w: World = { typed: { ...server }, baseline: { ...server }, words: 0, trace: [], strict: new Set(strict) }
  win.prksBeginWorkMetaSession(ctx, work())
  await paint()
  await check(w)
  for (let step = 1; ; step++) {
    const name = next(w, step)
    if (!name) break
    w.trace.push(name)
    expect(EVENTS[name].when(w), `${w.trace.join(' ')}: ${name} is not possible here`).toBe(true)
    await EVENTS[name].run(w)
    await check(w)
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

const WEIGHTS: Array<[EventName, number]> = [['edit', 4], ['edit-year', 2], ['cancel', 2], ['remote', 1], ['owner-replaced', 2], ['reload', 1]]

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
const ORDERS = 30
const LENGTH = 10

beforeAll(() => {
  win.eval(ownerResourceSource)
  win.eval(tabContextSource)
  win.eval(noteSaveSource)
  win.eval(uiSource)
  win.eval(editorBaseSource)
  win.eval(metadataEditorSource)
  win.eval(sourceEditorSource)
  registerWorkMetadataEditorBridge(window)
  registerPageLeaveGuardBridge(window)
  win.prksConfirmUnsavedRouteLeave = async () => {
    confirms += 1
    return false
  }
})

/** A new page on the Work's detail panel, in metadata mode. */
function openPage() {
  document.body.innerHTML = '<div id="host"></div><div id="panel-content" data-prks-owner-tab-id="tab-a"></div>'
  win.prksWorkspaceSnapshot = () => ({ focusedTabId: 'tab-a', mainTabId: 'tab-a', tabs: [] })
  win.prksMountTabContext('tab-a', document.getElementById('host')!)
  ctx = win.prksGetTabContext('tab-a')
  ctx.beginRoute({ name: 'work', params: { workId: WORK } })
  ctx.lastResolvedRoute = { name: 'work', params: { workId: WORK } }
  ctx.setEntity('work', work())
  ctx.ui.rightPanelTab = 'details'
  ctx.ui.workDetailsMode = 'metadata'
}

beforeEach(() => {
  server = { title: 'Alpha', year: '1999' }
  confirms = 0
  openPage()
})

afterEach(() => {
  resetWorkMetadataEditorForTests()
  resetPageLeaveGuardForTests()
  win.prksDestroyAllTabContexts()
  document.body.innerHTML = ''
})

describe('Work metadata tables', () => {
  it('cover every column of the issue with an event, an exit or a reason', () => {
    const columns = new Set([...Object.values(EVENTS).map((event) => event.column), ...Object.keys(NOT_IN_FAMILY)])
    expect([...columns].sort()).toEqual(['acknowledged', 'autosave', 'cancel', 'conflict', 'dirty', 'owner replacement', 'reload'])
    expect(new Set(WEIGHTS.map(([name]) => name))).toEqual(new Set(Object.keys(EVENTS)))
  })
})

describe('Work metadata defect sequences', () => {
  // #590: a reload or tab close dropped unsaved Edit Metadata changes without a warning.
  it('#590 guards unsaved metadata edits on reload and tab close', () =>
    runOrder(fixed(['edit', 'edit-year', 'reload'])).then(() => undefined))

  it('keeps the warning across a same-Work refresh and releases it when the tab closes', async () => {
    await runOrder(fixed(['edit', 'owner-replaced']))
    expect(pageLeaveGuard().held()).toEqual(['work-metadata:tab-a'])
    win.prksDestroyAllTabContexts()
    expect(pageLeaveGuard().held()).toEqual([])
  })

  it('stops warning once the edits are typed back', () =>
    runOrder(fixed(['edit', 'cancel', 'reload'])).then(() => undefined))

  it('reopens a clean form after a reload with what the server has', () =>
    runOrder(fixed(['edit', 'cancel', 'remote', 'reload', 'edit'])).then(() => undefined))
})

describe('Work metadata generated orders', () => {
  for (let i = 0; i < ORDERS; i++) {
    it(`seed ${SEED + i}`, () => runOrder(generated(SEED + i, LENGTH)).then(() => undefined))
  }
})
