/**
 * A same-Person refresh keeps the open profile editor and its dirty draft
 * (#1553). The reload warning MUST hold through the refresh's awaited reads,
 * not only after the route restores the draft. The real route render
 * (`prksCommitTabRouteRender` in `app.js`), TabContext, `people.js` and the
 * page leave guard run; every other app global is a no-op stand-in.
 *
 * The same stand-ins check what the Person route shows for a person deleted or
 * created on this device (and for a group created here), and when a returning connection repaints a page.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import appSource from '../../../frontend/js/app.js?raw'
import ownerResourceSource from '../../../frontend/js/owner-resource.js?raw'
import tabContextSource from '../../../frontend/js/tab-context.js?raw'
import peopleSource from '../../../frontend/js/components/people.js?raw'
import { pageLeaveGuard, registerPageLeaveGuardBridge, resetPageLeaveGuardForTests } from './page-leave-guard'

const PERSON = 'P1'
const FIELDS = { first_name: 'Hannah', last_name: 'Synthetic', aliases: '', about: 'Writes on ethics.' }

type Ctx = {
  root: HTMLElement
  ui: { personDetailEditing: boolean; personProfileDraft: Record<string, unknown> | null }
  setEntity: (type: string, value: unknown) => void
  getEntity: (type: string) => unknown
  beginRoute: (route: unknown) => number
  lastResolvedRoute: unknown
}

type W = Record<string, unknown> & {
  eval: (code: string) => void
  prksMountTabContext: (tabId: string, host: HTMLElement) => void
  prksGetTabContext: (tabId: string) => Ctx
  prksDestroyAllTabContexts: () => void
  prksBindPersonProfileDraft: (ctx: Ctx, personId: string, fields: object, groups: unknown[] | null, replace: boolean) => unknown
}
const win = window as unknown as W

let render: (ctx: Ctx, hash: string, options: object) => Promise<unknown>
let releaseDetail: ((value: unknown) => void) | null
let maybeRefresh: (owner: typeof ctx) => Promise<void>
let watchSession: () => void
let ctx: Ctx

function person() {
  return { id: PERSON, ...FIELDS, groups: [], works: [] }
}

function route(hash: string) {
  const personId = hash.split('/').pop()
  return { name: 'person', params: { personId }, hash, canonicalHash: hash, detail: true }
}

/* The app globals the person route reaches, beyond the real modules above. */
const app: Record<string, unknown> = {
  prksParseRoute: route,
  prksDurableOperationsOrNone: async () => [],
  prksPendingPersonDeletions: () => new Set(),
  prksPendingPersonCreates: () => [],
  prksOfflineDetailFetch: () => new Promise((resolve) => { releaseDetail = resolve }),
  prksResolveOfflinePerson: (read: { value: unknown }) => ({ person: read.value, unavailable: !read.value }),
  prksEffectivePersonRecord: async (value: unknown) => value,
  prksHydratePendingWorkMetadata: async () => undefined,
}

function unloadWarns(): boolean {
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

beforeAll(() => {
  win.eval(ownerResourceSource)
  win.eval(tabContextSource)
  win.eval(peopleSource)
  registerPageLeaveGuardBridge(window)
  // The person page paints through Vue; this checks the draft session only.
  win.renderPersonDetails = () => undefined
  win.updatePanelContent = () => undefined
  const slice = (declaration: string) => {
    const start = appSource.indexOf(declaration)
    expect(start).toBeGreaterThan(-1)
    return appSource.slice(start, appSource.indexOf('\n}\n', start) + 3)
  }
  // Any other free name is a no-op, so only the person route's own steps run.
  const scope = new Proxy(app, {
    has: (target, name) => typeof name === 'string' && !(name in globalThis) ? true : name in target,
    get: (target, name) => {
      if (name in target) return target[name as string]
      if (name === Symbol.unscopables) return undefined
      return name in globalThis ? (globalThis as Record<string | symbol, unknown>)[name] : () => undefined
    },
  })
  const load = (name: string, ...declarations: string[]) =>
    new Function('scope', 'with (scope) { ' + declarations.map(slice).join('') + ' return ' + name + '; }')(scope)
  render = load('prksCommitTabRouteRender', 'async function prksCommitTabRouteRender(')
  const refresh = ['async function prksOfflineMaybeRefreshRoute(', 'function prksOfflineRouteToRefresh(', 'function prksOfflineRouteIsRefreshable(']
  maybeRefresh = load('prksOfflineMaybeRefreshRoute', ...refresh)
  watchSession = load('initPrksConnectivityIndicator', 'function initPrksConnectivityIndicator(', ...refresh)
})

beforeEach(() => {
  releaseDetail = null
  const host = document.createElement('div')
  document.body.appendChild(host)
  win.prksMountTabContext('tab-1', host)
  ctx = win.prksGetTabContext('tab-1')
  win.prksGetFocusedTabContext = () => ctx
  ctx.beginRoute(route('#/person/' + PERSON))
  ctx.lastResolvedRoute = route('#/person/' + PERSON)
  ctx.setEntity('person', person())
  ctx.root.innerHTML = '<div data-prks-person-detail-view></div>'
  ctx.ui.personDetailEditing = true
  win.prksBindPersonProfileDraft(ctx, PERSON, { ...FIELDS }, [], true)
  win.prksBindPersonProfileDraft(ctx, PERSON, { about: 'Writes on ethics. Edited.' }, null, false)
})

afterEach(() => {
  resetPageLeaveGuardForTests()
  win.prksDestroyAllTabContexts()
  document.body.innerHTML = ''
})

describe('Person profile reload warning across a same-Person refresh', () => {
  it('warns while the refresh waits for its detail read', async () => {
    expect(unloadWarns()).toBe(true)
    const done = render(ctx, '#/person/' + PERSON, { internalRefresh: true })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(releaseDetail, 'the refresh waits on its detail read').not.toBeNull()
    expect(unloadWarns(), 'the kept draft still warns').toBe(true)
    expect(ctx.ui.personProfileDraft?.about).toBe('Writes on ethics. Edited.')
    releaseDetail!({ value: person(), source: 'server', cachedAt: null })
    await done
    expect(ctx.ui.personProfileDraft?.about).toBe('Writes on ethics. Edited.')
    expect(unloadWarns()).toBe(true)
  })

  it('stops warning when the refreshed Person is unavailable', async () => {
    const done = render(ctx, '#/person/' + PERSON, { internalRefresh: true })
    await new Promise((resolve) => setTimeout(resolve, 0))
    releaseDetail!({ value: null, source: 'unavailable', cachedAt: null })
    await done
    expect(ctx.ui.personProfileDraft).toBeNull()
    expect(unloadWarns()).toBe(false)
  })

  it('stops warning when the refresh fails', async () => {
    app.prksEffectivePersonRecord = async () => { throw new Error('read failed') }
    try {
      const done = render(ctx, '#/person/' + PERSON, { internalRefresh: true })
      await new Promise((resolve) => setTimeout(resolve, 0))
      releaseDetail!({ value: person(), source: 'server', cachedAt: null })
      await done
    } finally {
      app.prksEffectivePersonRecord = async (value: unknown) => value
    }
    expect(ctx.ui.personProfileDraft).toBeNull()
    expect(unloadWarns()).toBe(false)
  })

  it('does not keep the draft for another Person', async () => {
    const done = render(ctx, '#/person/P2', { internalRefresh: true })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(ctx.ui.personProfileDraft).toBeNull()
    expect(unloadWarns()).toBe(false)
    releaseDetail!({ value: { ...person(), id: 'P2' }, source: 'server', cachedAt: null })
    await done
  })
})

describe('The Person page and the changes that wait on this device', () => {
  const present = vi.fn()
  const show = vi.fn()

  beforeEach(() => {
    present.mockClear()
    show.mockClear()
    app.prksPresentVueRoute = present
    win.renderPersonDetails = show
  })

  afterEach(() => {
    delete app.prksPresentVueRoute
    delete app.prksPendingCreatedPerson
    win.renderPersonDetails = () => undefined
    app.prksPendingPersonDeletions = () => new Set()
    app.prksPendingPersonCreates = () => []
    app.prksHydratePendingWorkMetadata = async () => undefined
  })

  it('has no page for a person deleted here, also when the server still sends one', async () => {
    app.prksPendingPersonDeletions = () => new Set([PERSON])
    const done = render(ctx, '#/person/' + PERSON, { internalRefresh: true })
    await vi.waitFor(() => expect(releaseDetail).not.toBeNull())
    releaseDetail!({ value: person(), source: 'server', cachedAt: null })
    await done
    expect(show).not.toHaveBeenCalled()
    expect(present).toHaveBeenCalledWith(ctx, expect.anything(), 'person',
      expect.objectContaining({ availability: 'unavailable', person: null }))
    expect(ctx.getEntity('person')).toBeNull()
  })

  it('shows a person created here and does not ask the server for them', async () => {
    const created = { ...person(), first_name: 'New' }
    app.prksPendingPersonCreates = () => [{ entity_id: PERSON }]
    app.prksPendingCreatedPerson = () => created
    await render(ctx, '#/person/' + PERSON, { internalRefresh: true })
    expect(releaseDetail).toBeNull()
    expect(show).toHaveBeenCalledWith(ctx, created, expect.anything())
  })

  it('shows a person or group whose creation reaches the server while the page opens', async () => {
    const creates = (ops: { entity_id: string }[]) => ops
    const pending = (id: string, ops: { entity_id: string }[]) =>
      ops.some((op) => op.entity_id === id) ? { ...person(), id, name: 'New' } : null
    const stubs = {
      prksPendingPersonCreates: creates,
      prksPendingCreatedPerson: pending,
      prksPendingPersonGroupDeletions: () => new Set(),
      prksPendingPersonGroupCreates: creates,
      prksPendingCreatedPersonGroup: async (id: string, ops: { entity_id: string }[]) => pending(id, ops),
      prksResolveOfflinePersonGroup: () => ({ group: null, unavailable: true }),
      prksEffectivePersonGroupRecord: async (value: unknown) => value,
      prksParseRoute: (hash: string) => hash.startsWith('#/people/groups/')
        ? { name: 'person-group-detail', params: { groupId: 'G1' }, hash, canonicalHash: hash, detail: true }
        : route(hash),
    }
    const previous = { ...app }
    Object.assign(app, stubs)
    try {
      for (const [id, hash] of [[PERSON, '#/person/' + PERSON], ['G1', '#/people/groups/G1']] as const) {
        const reads = vi.fn(async () => [] as { entity_id: string }[]).mockResolvedValueOnce([{ entity_id: id }])
        app.prksDurableOperationsOrNone = reads
        await render(ctx, hash, { internalRefresh: true })
      }
    } finally {
      for (const name of Object.keys(stubs)) delete app[name]
      Object.assign(app, previous)
    }
    expect(show).toHaveBeenCalledWith(ctx, expect.objectContaining({ id: PERSON }), expect.anything())
    expect(present).toHaveBeenCalledWith(ctx, expect.anything(), 'person-group-detail',
      expect.objectContaining({ availability: 'ready', groupId: 'G1' }))
    expect(present).not.toHaveBeenCalledWith(ctx, expect.anything(), expect.anything(),
      expect.objectContaining({ availability: 'unavailable' }))
  })

  it('reads the waiting file changes before it shows the files', async () => {
    const steps: string[] = []
    show.mockImplementationOnce(() => steps.push('show'))
    app.prksHydratePendingWorkMetadata = async () => { steps.push('read') }
    const done = render(ctx, '#/person/' + PERSON, { internalRefresh: true })
    await vi.waitFor(() => expect(releaseDetail).not.toBeNull())
    releaseDetail!({ value: person(), source: 'server', cachedAt: null })
    await done
    expect(steps).toEqual(['read', 'show'])
  })
})

describe('A cached page when the connection returns', () => {
  const repaint = vi.fn()

  beforeEach(() => {
    repaint.mockClear()
    app.prksGetFocusedTabContext = () => ctx
    app.prksRenderTabRoute = repaint
    app.prksOfflineRuntimeState = () => 'online'
    ctx.root.innerHTML = '<div data-prks-role="offline-provenance-banner"></div>'
    ctx.ui.personDetailEditing = false
  })

  afterEach(() => {
    delete app.prksGetFocusedTabContext
    delete app.prksRenderTabRoute
    delete app.prksOfflineRuntimeState
  })

  it('reads again', async () => {
    await maybeRefresh(ctx)
    expect(repaint).toHaveBeenCalledOnce()
  })

  it.each([
    'personDetailEditing', 'argumentEditing', 'personGroupEditing', 'personGroupMembersEditing', 'playlistEditing',
  ])('stays as it is while %s is on', async (mode) => {
    Object.assign(ctx.ui, { [mode]: true })
    await maybeRefresh(ctx)
    expect(repaint).not.toHaveBeenCalled()
  })

  it('reads again after a sign-in when it still loads or shows a failed read, and not when it is complete', async () => {
    let signedIn: (event: object) => void = () => undefined
    Object.assign(window, { prksBrowserScope: { subscribe: (listener: typeof signedIn) => { signedIn = listener } } })
    app.prksForEachMountedTabContext = (fn: (owner: typeof ctx) => void) => fn(ctx)
    app.prksGetFocusedTabContext = () => null
    try {
      watchSession()
      const event = { type: 'signed-in', lastAnswerAt: Date.now() + 1000 }
      ctx.root.innerHTML = '<p>Complete</p>'
      signedIn(event)
      await Promise.resolve()
      expect(repaint).not.toHaveBeenCalled()

      ctx.root.innerHTML = '<button id="prks-route-retry"></button>'
      pageLeaveGuard().hold('passage-title:tab-1', () => true)
      signedIn(event)
      await Promise.resolve()
      expect(repaint, 'a changed Passage title stays').not.toHaveBeenCalled()
      pageLeaveGuard().release('passage-title:tab-1')

      signedIn(event)
      await vi.waitFor(() => expect(repaint).toHaveBeenCalledOnce())

      ctx.root.innerHTML = '<p>Loading</p>'
      ctx.beginRoute(route('#/person/P2'))
      signedIn(event)
      await vi.waitFor(() => expect(repaint).toHaveBeenCalledTimes(2))
      expect(repaint).toHaveBeenLastCalledWith(ctx, '#/person/P2', expect.anything())
    } finally {
      Reflect.deleteProperty(window, 'prksBrowserScope')
      delete app.prksForEachMountedTabContext
    }
  })

  it('stays as it is while the file details are edited', async () => {
    Object.assign(ctx.ui, { workDetailsMode: 'metadata' })
    await maybeRefresh(ctx)
    expect(repaint).not.toHaveBeenCalled()
  })
})
