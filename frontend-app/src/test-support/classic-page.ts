/**
 * The classic scripts of `index.html`, run in page order in this test window
 * with an in-memory IndexedDB. The server is `answers`: a path that is not in
 * it is a 404, and `setReachable(false)` makes every request fail. The Vue route
 * presenter is a recorder, so a test reads what the coordinator hands to Vue.
 */
import { vi } from 'vitest'
import index from '../../../frontend/index.html?raw'
import idbSource from '../../../frontend/vendor/idb/idb.min.js?raw'
import fakeIndexedDbSource from '../../../tests/browser/lib/fake_indexeddb.js?raw'

const scripts = import.meta.glob<string>('../../../frontend/js/**/*.js', { query: '?raw', import: 'default' })

export interface ClassicContext {
  root: HTMLElement
  generation: number
  ui: Record<string, unknown>
  lastResolvedRoute: { name: string } | null
  getEntity: (type: string) => Record<string, unknown> | null
  setEntity: (type: string, value: unknown) => void
  isCurrent: (generation: number) => boolean
  beginRoute: (route: unknown) => number
  registerCleanup: (fn: () => void) => void
  routeSidebar: Record<string, unknown>
  [key: string]: unknown
}

export type RouteRequest = Record<string, unknown> & { feature: string; host: HTMLElement; owner: ClassicContext }

type PageWindow = Window & typeof globalThis & Record<string, unknown> & {
  eval: (code: string) => void
  prksMountTabContext: (tabId: string, host: HTMLElement) => void
  prksGetTabContext: (tabId: string) => ClassicContext
  prksDestroyAllTabContexts: () => void
  prksSync: { store: Record<string, (...args: unknown[]) => Promise<{ entity_id: string }>> } & Record<string, unknown>
  prksOfflineMaybeRefreshRoute: (ctx: ClassicContext) => Promise<void>
  prksReloadTagsVocabulary: (ctx: ClassicContext, generation: number) => Promise<boolean>
  prksTagsQueueChanged: (ctx: ClassicContext, generation: number) => Promise<void>
  prksVuePresentRoute: (request: RouteRequest) => boolean
  prksTabContextIsFocused: (ctx: ClassicContext) => boolean
  prksResolveWorkLifecycle: (workId: string) => Promise<string | null>
  prksRequest: (path: string) => Promise<unknown>
  prksRenderTabRoute: (ctx: ClassicContext, hash: string, options?: object) => Promise<unknown>
}
export const page = window as unknown as PageWindow

const session = {
  auth_mode: 'session',
  instance_id: '11111111-1111-4111-8111-111111111111',
  user: { id: '33333333-3333-4333-8333-333333333333', display_name: 'Reader' },
  library: { id: '22222222-2222-4222-8222-222222222222', name: 'Library', role: 'owner', epoch: 1 },
  expires_at: '2099-01-01T00:00:00+00:00',
}

/** JSON by request path, a status for an error answer, or a function for either. */
export const answers = new Map<string, unknown>()
export const requests: string[] = []
export const presented: RouteRequest[] = []
export const dismissRoute = vi.fn()
let reachable = true
const syncListeners = new Set<(event: object) => void>()
let databases: Map<string, { _stores: Map<string, { rows: unknown[] }> }>

// Node's, which the DOM types of this project do not name.
declare const setImmediate: (fn: (value?: unknown) => void) => void

let storageTurns = 0
function storageTurn(fn: () => void): void {
  storageTurns += 1
  setImmediate(() => {
    storageTurns -= 1
    fn()
  })
}

async function answer(input: RequestInfo | URL): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href)
  const path = url.pathname + url.search
  requests.push(path)
  if (!reachable) throw new TypeError('Failed to fetch')
  let body = path === '/api/session' ? session : answers.get(path)
  if (typeof body === 'function') body = await (body as () => unknown)()
  if (body === undefined) body = 404
  const status = typeof body === 'number' ? body : 200
  return new Response(JSON.stringify(status === 200 ? body : { error: 'Refused' }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

export async function loadClassicPage(): Promise<void> {
  vi.stubGlobal('fetch', answer)
  type Factory = IDBFactory & { __databases: typeof databases }
  const module = { exports: {} as { createFakeIndexedDBFactory: (options: object) => Factory } }
  new Function('module', 'globalThis', 'setImmediate', fakeIndexedDbSource)(module, window, storageTurn)
  const indexedDb = module.exports.createFakeIndexedDBFactory({ ordered: true })
  databases = indexedDb.__databases
  Object.defineProperty(window, 'indexedDB', { configurable: true, value: indexedDb })
  page.eval(idbSource)
  for (const [, name] of index.matchAll(/<script src="\/js\/([^"]+)"/g)) {
    page.eval(await scripts[`../../../frontend/js/${name}`]!())
  }
  // The queue records changes and never sends them.
  const { store } = page.prksSync
  page.prksSync = {
    store,
    changed: () => {},
    subscribe: (listener: (event: object) => void) => {
      syncListeners.add(listener)
      return () => syncListeners.delete(listener)
    },
  }
  page.prksVuePresentRoute = (request: unknown) => {
    presented.push(request as RouteRequest)
    return true
  }
  page.prksVueDismissRoute = dismissRoute
}

/** Opens `hash` in the only tab of a page that has no stored data yet. */
export function openClassicPage(): ClassicContext {
  answers.clear()
  setReachable(true)
  for (const database of databases.values()) for (const store of database._stores.values()) store.rows.length = 0
  document.body.innerHTML = '<main></main>'
  page.prksMountTabContext('main', document.querySelector<HTMLElement>('main')!)
  presented.length = 0
  requests.length = 0
  dismissRoute.mockClear()
  return page.prksGetTabContext('main')
}

const requestsWait = () => Object.values(window.prksRequestCoordinatorSnapshot?.()?.current ?? {}).some((count) => Number(count) > 0)

/** Leaves the page after its last request and storage write: a late one would belong to the next test. */
export async function closeClassicPage(): Promise<void> {
  page.prksDestroyAllTabContexts()
  // A read that was refused is sent again after a pause. A 404 ends it, and is not kept for the next test.
  answers.clear()
  reachable = true
  do await new Promise((resolve) => setImmediate(resolve))
  while (storageTurns > 0 || requestsWait())
}

/** The last request that the coordinator handed to Vue, after it rendered `hash`. */
export async function render(ctx: ClassicContext, hash: string, options: object = {}): Promise<RouteRequest> {
  await page.prksRenderTabRoute(ctx, hash, { leaveApproved: true, ...options })
  return presented.at(-1)!
}

/** Tells the page that the queue on this device changed. */
export function queueChanged(): void {
  for (const listener of syncListeners) listener({})
}

/** For a script whose test reset makes it subscribe again. */
export function forgetQueueListeners(): void {
  syncListeners.clear()
}

export function setReachable(value: boolean): void {
  reachable = value
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(value)
}
