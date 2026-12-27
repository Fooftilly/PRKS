/**
 * Generated event orders for the Person profile editor (#1517). The real
 * `people.js` draft session runs in a real TabContext: the form writes the
 * draft through `prksBindPersonProfileDraft` (the `bindDraft` intent), the
 * panel Done runs `closePersonProfileEdit` (the `person-edit-close` action),
 * and in-app leave asks `prksAssessPersonProfileLeave`.
 *
 * EXITS says how each way of closing the editor must treat unsaved edits;
 * EVENTS says when each event may happen. Every generated order checks both
 * after every step; panel Done and reload are exits checked as events. Saving is outside this family's orders: it goes through
 * the durable Person field queue, which has its own tests.
 */
import '../../../../frontend/js/research-links.js'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import ownerResourceSource from '../../../../frontend/js/owner-resource.js?raw'
import tabContextSource from '../../../../frontend/js/tab-context.js?raw'
import peopleSource from '../../../../frontend/js/components/people.js?raw'
import peopleGroupsSource from '../../../../frontend/js/components/people-groups.js?raw'
import { registerPageLeaveGuardBridge, resetPageLeaveGuardForTests } from '../../lifecycle/page-leave-guard'

const FIELDS = ['first_name', 'last_name', 'aliases', 'about'] as const
type Field = (typeof FIELDS)[number]
type Fields = Record<Field, string>

type Ctx = {
  tabId: string
  generation: number
  ui: { personDetailEditing: boolean; personProfileDraft: (Fields & { personId: string; groups?: unknown[] }) | null }
  lastResolvedRoute: { name: string; params: { personId: string } } | null
  setEntity: (type: string, value: unknown) => void
  getEntity: (type: string) => unknown
  beginRoute: (route: { name: string; params: { personId: string } }) => number
}

type W = Record<string, unknown> & {
  eval: (code: string) => void
  prksMountTabContext: (tabId: string, host: HTMLElement) => void
  prksGetTabContext: (tabId: string) => Ctx
  prksDestroyAllTabContexts: () => void
  openPersonProfileEdit: () => void
  closePersonProfileEdit: NonNullable<Window['closePersonProfileEdit']>
  prksBindPersonProfileDraft: (ctx: Ctx, personId: string, fields: Partial<Fields>, groups: unknown[] | null, replace: boolean) => unknown
  prksAssessPersonProfileLeave: (ctx: Ctx) => unknown
  prksRetainPersonEditAcrossRefresh: (ctx: Ctx, keep: boolean, draft: unknown, keepWorks: boolean) => void
  prksMountPersonProfileGroupPicker: (ctx: Ctx, person: unknown, editor: HTMLElement) => Promise<void>
}
const win = window as unknown as W

const PERSON = 'P1'
let server: Fields
let ctx: Ctx
let confirms: number

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

function person() {
  return { id: PERSON, ...server, birth_date: '', death_date: '', image_url: '', link_wikipedia: '', link_stanford_encyclopedia: '', link_iep: '', links_other: '', groups: [] }
}

/* ---- the model ---- */

type World = {
  editing: boolean
  /** What the form shows and the user typed. */
  typed: Fields
  /** The form's baseline: the person as the edit session opened it. */
  baseline: Fields
  words: number
  trace: EventName[]
  strict: Set<string>
}

const same = (a: Fields, b: Fields) => FIELDS.every((field) => a[field] === b[field])
const dirty = (w: World) => w.editing && !same(w.typed, w.baseline)

/**
 * What one way of leaving did: the prompts it showed, its answer (null when
 * it lets the user go) and the draft it left.
 */
type Outcome = { prompts: number; answer: string | null; draft: Fields | null }

type Exit = {
  rule: string
  /** Leaves this way once; a prompt answers Keep editing. */
  probe: () => Promise<Outcome>
  accepts: (o: Outcome, w: World) => boolean
  /** An open defect: what master shows instead. Generated orders accept it; its own sequence does not. */
  gap?: { issue: string; shows: (o: Outcome, w: World) => boolean }
}

function draftFields(): Fields | null {
  const draft = ctx.ui.personProfileDraft
  return draft ? (Object.fromEntries(FIELDS.map((field) => [field, draft[field]])) as Fields) : null
}

const sameDraft = (a: Fields | null, b: Fields | null) => (a === null || b === null ? a === b : same(a, b))

/**
 * Exit table. Each way of closing the editor MUST ask exactly when the
 * draft is dirty, and Keep editing MUST keep the draft unchanged. A check
 * answers Keep editing, so it never closes a dirty editor; it does close a
 * clean one, which the model follows.
 */
const EXITS: Record<string, Exit> = {
  navigate: {
    rule: 'in-app leave asks before discarding',
    probe: async () => {
      const before = confirms
      const answer = (await win.prksAssessPersonProfileLeave(ctx)) as { status?: string } | null | undefined
      return { prompts: confirms - before, answer: answer == null ? null : String(answer.status), draft: draftFields() }
    },
    accepts: (o, w) => dirty(w)
      ? o.prompts === 1 && o.answer === 'rejected-unsaved-edit' && sameDraft(o.draft, w.typed)
      : o.prompts === 0 && o.answer === null && sameDraft(o.draft, w.editing ? w.typed : null),
  },
}

/** Panel Done: the same rule, checked as an event because a clean Done closes. */
const DONE: Exit = {
  rule: 'panel Done asks before discarding',
  probe: async () => {
    const before = confirms
    await win.closePersonProfileEdit()
    await settle()
    return { prompts: confirms - before, answer: ctx.ui.personDetailEditing ? 'kept editing' : null, draft: draftFields() }
  },
  accepts: (o, w) => dirty(w)
    ? o.prompts === 1 && o.answer === 'kept editing' && sameDraft(o.draft, w.typed)
    : o.prompts === 0 && o.answer === null && o.draft === null,
}

/**
 * Reload or tab close: a dirty draft MUST be warned about (the user stays)
 * or come back when the user opens Edit profile again. Checked as an event,
 * because an unwarned reload replaces the page.
 */
const RELOAD: Exit = {
  rule: 'reload or tab close warns, or the reopened form keeps the draft',
  probe: async () => {
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    if (event.defaultPrevented) return { prompts: 1, answer: 'stayed', draft: draftFields() }
    window.dispatchEvent(new Event('pagehide'))
    win.prksDestroyAllTabContexts()
    document.body.innerHTML = ''
    openPage()
    openEditor()
    return { prompts: 0, answer: null, draft: draftFields() }
  },
  accepts: (o, w) => dirty(w)
    ? sameDraft(o.draft, w.typed) && ((o.prompts === 1 && o.answer === 'stayed') || (o.prompts === 0 && o.answer === null))
    : o.prompts === 0 && o.answer === null && sameDraft(o.draft, server),
}

type EventName = 'open' | 'edit' | 'edit-name' | 'cancel' | 'done' | 'remote' | 'owner-replaced' | 'reload'

/** Each event names the issue's column it exercises. */
const EVENTS: Record<EventName, { column: string; when: (w: World) => boolean; run: (w: World) => Promise<void> | void }> = {
  open: {
    column: 'dirty',
    when: (w) => !w.editing,
    run: (w) => {
      openEditor()
      w.editing = true
      w.typed = { ...server }
      w.baseline = { ...server }
    },
  },
  edit: { column: 'dirty', when: (w) => w.editing, run: (w) => type(w, 'about', w.typed.about + ' w' + ++w.words) },
  'edit-name': { column: 'dirty', when: (w) => w.editing, run: (w) => type(w, 'last_name', w.typed.last_name + ++w.words) },
  cancel: {
    column: 'cancel',
    // The user types the baseline back.
    when: (w) => dirty(w),
    run: (w) => { for (const field of FIELDS) type(w, field, w.baseline[field]) },
  },
  done: {
    column: 'cancel',
    when: (w) => w.editing,
    run: async (w) => {
      const outcome = await DONE.probe()
      checkExit('done', DONE, w, outcome)
      // Kept editing only when it asked; a clean Done closes.
      if (outcome.answer === null) w.editing = false
    },
  },
  remote: {
    column: 'conflict',
    // Another tab changes a field this form did not touch.
    when: () => true,
    run: (w) => { server = { ...server, aliases: server.aliases + ' r' + ++w.words } },
  },
  'owner-replaced': {
    column: 'owner replacement',
    // A same-person refresh: a new route generation keeps the open editor and its draft.
    when: () => true,
    run: () => {
      const editing = ctx.ui.personDetailEditing
      const draft = ctx.ui.personProfileDraft
      ctx.beginRoute({ name: 'person', params: { personId: PERSON } })
      ctx.lastResolvedRoute = { name: 'person', params: { personId: PERSON } }
      ctx.setEntity('person', person())
      win.prksRetainPersonEditAcrossRefresh(ctx, editing, draft, false)
    },
  },
  reload: {
    column: 'reload',
    when: () => true,
    run: async (w) => {
      const outcome = await RELOAD.probe()
      checkExit('reload', RELOAD, w, outcome)
      if (outcome.answer === 'stayed') return
      // A new page, where the user opened Edit profile again.
      w.editing = true
      w.typed = outcome.draft!
      w.baseline = { ...server }
    },
  },
}

/** Columns of the issue this family has no event for, and why. */
const NOT_IN_FAMILY: Record<string, string> = {
  autosave: 'the form saves only by Save profile',
  acknowledged: 'saves go through the durable Person field queue, tested on their own',
}

function type(w: World, field: Field, value: string) {
  win.prksBindPersonProfileDraft(ctx, PERSON, { [field]: value }, null, false)
  w.typed = { ...w.typed, [field]: value }
}

function checkExit(name: string, exit: Exit, w: World, o: Outcome) {
  if (exit.accepts(o, w)) return
  const known = !!exit.gap && !w.strict.has(exit.gap.issue) && exit.gap.shows(o, w)
  expect(known, `${w.trace.join(' ') || 'open'}: ${name}: ${exit.rule}; dirty ${dirty(w)}, showed ${JSON.stringify(o)}`).toBe(true)
}

async function check(w: World) {
  const after = w.trace.join(' ') || 'open'
  expect(ctx.ui.personDetailEditing, `${after}: editing`).toBe(w.editing)
  if (w.editing) {
    const draft = ctx.ui.personProfileDraft!
    expect(Object.fromEntries(FIELDS.map((field) => [field, draft[field]])), `${after}: the draft holds what was typed`).toEqual(w.typed)
  }
  for (const [name, exit] of Object.entries(EXITS)) checkExit(name, exit, w, await exit.probe())
}

async function runOrder(next: (w: World, step: number) => EventName | null, strict: string[] = []): Promise<World> {
  const w: World = { editing: false, typed: { ...server }, baseline: { ...server }, words: 0, trace: [], strict: new Set(strict) }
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

const WEIGHTS: Array<[EventName, number]> = [
  ['open', 3], ['edit', 4], ['edit-name', 2], ['cancel', 2], ['done', 2], ['remote', 1], ['owner-replaced', 2], ['reload', 1],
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

beforeAll(() => {
  win.eval(ownerResourceSource)
  win.eval(tabContextSource)
  win.eval(peopleSource)
  win.eval(peopleGroupsSource)
  win.prksEffectivePersonGroupCatalogue = async () => [{ id: 'G1', name: 'Ethicists' }]
  registerPageLeaveGuardBridge(window)
  // The person page paints through Vue; this family checks the draft session only.
  win.renderPersonDetails = () => undefined
  win.updatePanelContent = () => undefined
  win.prksConfirmUnsavedRouteLeave = async () => {
    confirms += 1
    return false
  }
})

/** A page with the Person open in one tab. */
function openPage() {
  const host = document.createElement('div')
  document.body.appendChild(host)
  win.prksMountTabContext('tab-1', host)
  ctx = win.prksGetTabContext('tab-1')
  win.prksGetFocusedTabContext = () => ctx
  ctx.beginRoute({ name: 'person', params: { personId: PERSON } })
  ctx.lastResolvedRoute = { name: 'person', params: { personId: PERSON } }
  ctx.setEntity('person', person())
}

/** Edit profile: the form mounts and binds its baseline, as the Vue Person form does. */
function openEditor() {
  win.openPersonProfileEdit()
  win.prksBindPersonProfileDraft(ctx, PERSON, { ...server }, [], true)
}

beforeEach(() => {
  server = { first_name: 'Hannah', last_name: 'Synthetic', aliases: '', about: 'Writes on ethics.' }
  confirms = 0
  openPage()
})

afterEach(() => {
  resetPageLeaveGuardForTests()
  win.prksDestroyAllTabContexts()
  document.body.innerHTML = ''
})

describe('Person profile tables', () => {
  it('cover every column of the issue with an event or a reason', () => {
    const columns = new Set([...Object.values(EVENTS).map((event) => event.column), ...Object.keys(NOT_IN_FAMILY)])
    expect([...columns].sort()).toEqual(['acknowledged', 'autosave', 'cancel', 'conflict', 'dirty', 'owner replacement', 'reload'])
    expect(new Set(WEIGHTS.map(([name]) => name))).toEqual(new Set(Object.keys(EVENTS)))
  })
})

describe('Person profile defect sequences', () => {
  // #403: the panel Done discarded unsaved profile edits without asking.
  it('#403 asks before the panel Done discards unsaved edits', () =>
    runOrder(fixed(['open', 'edit', 'done'])).then(() => undefined))

  it('#403 closes a dirty editor on Done once the user discards', async () => {
    await runOrder(fixed(['open', 'edit']))
    const keepEditing = win.prksConfirmUnsavedRouteLeave
    const before = confirms
    win.prksConfirmUnsavedRouteLeave = async () => {
      confirms += 1
      return true
    }
    try {
      await win.closePersonProfileEdit()
    } finally {
      win.prksConfirmUnsavedRouteLeave = keepEditing
    }
    expect(confirms - before).toBe(1)
    expect(ctx.ui.personDetailEditing).toBe(false)
    expect(ctx.ui.personProfileDraft).toBeNull()
  })

  // #1553: a reload or tab close dropped unsaved profile edits without a warning.
  it('#1553 guards unsaved profile edits on reload and tab close', () =>
    runOrder(fixed(['open', 'edit', 'reload'])).then(() => undefined))

  it('stops warning once the editor closes', () =>
    runOrder(fixed(['open', 'edit', 'cancel', 'done', 'reload'])).then(() => undefined))

  it('reopens a clean editor after a reload with what the server has', () =>
    runOrder(fixed(['open', 'edit', 'cancel', 'remote', 'reload'])).then(() => undefined))

  // A Group-only change sets the draft's groups through the Group picker, not the form binding.
  it('#1553 guards a Group-only profile edit on reload, and not once it is undone', async () => {
    await runOrder(fixed(['open']))
    const root = (ctx as unknown as { root: HTMLElement }).root
    root.innerHTML = `<div class="person-panel-edit" data-person-edit-id="${PERSON}"><div id="pd-group-chips"></div>` +
      '<input id="pd-group-search"><div id="pd-group-results"></div><button id="pd-group-add-btn"></button></div>'
    await win.prksMountPersonProfileGroupPicker(ctx, person(), root.querySelector('.person-panel-edit') as HTMLElement)
    const unload = () => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }
    win.prksHideInlineComboboxResults = (el: HTMLElement) => el.classList.add('hidden')
    const search = root.querySelector<HTMLInputElement>('#pd-group-search')!
    search.focus()
    await settle()
    root.querySelector<HTMLElement>('.result-item')!.dispatchEvent(new MouseEvent('mousedown', { cancelable: true }))
    expect(search.value).toBe('')
    expect(root.querySelector('#pd-group-results')!.classList.contains('hidden')).toBe(true)
    search.click()
    await settle()
    expect(root.querySelector('.result-item:not(.no-results)')).toBeNull()
    await settle()
    expect(ctx.ui.personProfileDraft!.groups).toEqual([{ id: 'G1', name: 'Ethicists' }])
    expect(unload(), 'a Group-only edit warns').toBe(true)
    ;(root.querySelector('.pd-group-chip-remove') as HTMLButtonElement).click()
    await settle()
    expect(ctx.ui.personProfileDraft!.groups).toEqual([])
    expect(unload(), 'the undone Group edit does not warn').toBe(false)
    search.click()
    await settle()
    expect(root.querySelector('.result-item')!.textContent).toBe('Ethicists')
  })

  it('closes a clean editor on Done without asking', async () => {
    const w = await runOrder(fixed(['open', 'edit', 'cancel', 'done']))
    expect(w.editing).toBe(false)
  })
})

describe('Person profile generated orders', () => {
  for (let i = 0; i < ORDERS; i++) {
    it(`seed ${SEED + i}`, () => runOrder(generated(SEED + i, LENGTH)).then(() => undefined))
  }
})
