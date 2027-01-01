import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActivityUpdateRequest } from '../../api/generated/openapi'
import { registerActivity } from './activity'

const NOW = Date.parse('2026-05-01T10:00:00.000Z')
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString()
const work = (id: string, minutes = 0, page: number | null = null) => ({ type: 'work', id, title: `Title ${id}`, page, at: at(minutes) })
const search = (q: string) => ({ mode: 'all' as const, q, tag: '', author: '', publisher: '', copy_kind: '' as const, copy_place: '' })
const found = (q: string, results = 1, minutes = 0) => ({ search: search(q), results, at: at(minutes) })

interface Answer { user_id: string, records: unknown[], searches: unknown[], keep_searches: boolean, changed_at: string }

let account: { key: string, userId: string } | null
let server: Answer
let answer: () => Response | Promise<Response>
let sent: (ActivityUpdateRequest | null)[]
let goOnline: (state: string) => void
let tellSync: (event: unknown) => void
let stop: () => void
let queue: { operation: string, entity_id: string, status: string }[]

const settled = () => vi.advanceTimersByTimeAsync(0)
const own = () => window.prksActivity!
const ids = () => own().view().records.map((row) => row.id)
const queries = () => own().view().searches.map((row) => row.search.q)

async function start(): Promise<void> {
  stop = registerActivity(window)
  await settled()
}

beforeEach(async () => {
  vi.useFakeTimers({ now: NOW })
  localStorage.clear()
  account = { key: 'a', userId: 'U-a' }
  server = { user_id: 'U-a', records: [], searches: [], keep_searches: true, changed_at: at(0) }
  sent = []
  queue = []
  answer = () => Response.json(server)
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    sent.push(init?.body ? JSON.parse(String(init.body)) as ActivityUpdateRequest : null)
    return answer()
  }))
  window.prksBrowserScope = { current: () => account, resolve: async () => account, pageEpoch: () => '1',
    verify: async () => 'same', subscribe: () => () => {} }
  window.prksScopeRemovalGeneration = () => 0
  window.prksOfflineRuntimeSubscribe = (listener) => { goOnline = listener; return () => {} }
  window.prksSync = { subscribe: (listener: (event: unknown) => void) => { tellSync = listener; return () => {} } } as never
  window.prksProjectOperations = async () => queue as never
  await start()
})
afterEach(() => {
  stop()
  for (const name of ['prksBrowserScope', 'prksScopeRemovalGeneration', 'prksOfflineRuntimeSubscribe', 'prksSync', 'prksProjectOperations', 'prksIsLivePendingWorkCreation'] as const) {
    delete window[name]
  }
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const offline = () => { answer = () => Promise.reject(new TypeError('offline')) }

describe('what the account opened last', () => {
  it('shows the list of the server on a page that is not secure', async () => {
    stop()
    localStorage.clear()
    const real = globalThis.crypto
    vi.stubGlobal('crypto', { getRandomValues: real.getRandomValues.bind(real) })
    server = { ...server, records: [work('W-1')] }
    await start()
    void own().refresh()
    await settled()
    expect(ids()).toEqual(['W-1'])
  })

  it('keeps a record made on this device until the server knows it', async () => {
    queue = [{ operation: 'CREATE_PROJECT', entity_id: 'P-1', status: 'pending' }]
    own().opened('project', 'P-1', 'One')
    own().opened('work', 'W-1', 'Two')
    await settled()
    expect(sent.flatMap((request) => request?.opened ?? []).map((row) => row.id)).toEqual(['W-1'])
    expect(ids()).toContain('P-1')
    tellSync({ acknowledged: {}, operation: 'CREATE_PROJECT', op: { entity_id: 'P-1' } })
    await settled()
    expect(sent.at(-1)?.opened).toMatchObject([{ type: 'project', id: 'P-1' }])
  })

  it('keeps a file made on this device until the server knows it', async () => {
    window.prksIsLivePendingWorkCreation = (id) => id === 'W-1'
    own().opened('work', 'W-1', 'One')
    await settled()
    expect(sent.flatMap((request) => request?.opened ?? [])).toEqual([])
    tellSync({ acknowledged: {}, operation: 'CREATE_WORK', op: { entity_id: 'W-1' } })
    await settled()
    expect(sent.at(-1)?.opened).toMatchObject([{ id: 'W-1' }])
  })

  it('leaves out a Project whose deletion waits, and brings it back when the deletion is discarded', async () => {
    server.records = [{ ...work('P-1'), type: 'project' }, work('W-1')]
    await own().refresh()
    queue = [{ operation: 'DELETE_PROJECT', entity_id: 'P-1', status: 'pending' }]
    tellSync(undefined)
    await settled()
    expect(ids()).toEqual(['W-1'])
    queue = []
    tellSync(undefined)
    await settled()
    expect(ids()).toEqual(['P-1', 'W-1'])
  })

  it('is shown at once, and the answer of the server takes its place', async () => {
    server.records = [work('W-1', 0, 12), work('W-2', -60)]
    own().opened('work', 'W-1', 'Title W-1')
    expect(ids()).toEqual(['W-1'])
    await settled()
    expect(sent).toEqual([{ user_id: 'U-a', opened: [{ type: 'work', id: 'W-1', age_ms: 0 }], searched: [] }])
    expect(own().view().records).toEqual([
      { type: 'work', id: 'W-1', title: 'Title W-1', page: 12, at: NOW },
      { type: 'work', id: 'W-2', title: 'Title W-2', page: null, at: NOW - 3_600_000 },
    ])
  })

  it('waits offline, also over a reload, and goes out with its age', async () => {
    offline()
    own().opened('work', 'W-1', 'One')
    await vi.advanceTimersByTimeAsync(5000)
    own().opened('project', 'P-1', 'Two')
    await settled()
    stop()
    await start()
    expect(ids()).toEqual(['P-1', 'W-1'])
    answer = () => Response.json(server)
    sent = []
    goOnline('online')
    await settled()
    expect(sent[0]?.opened).toEqual([{ type: 'project', id: 'P-1', age_ms: 0 }, { type: 'work', id: 'W-1', age_ms: 5000 }])
    goOnline('online')
    await settled()
    expect(sent).toHaveLength(1)
  })

  it('sends nothing while PRKS is offline, and all of it afterwards', async () => {
    let state = 'offline'
    window.prksOfflineRuntimeState = () => state
    sent = []
    own().opened('work', 'W-1', 'One')
    await settled()
    expect([sent, ids()]).toEqual([[], ['W-1']])
    state = 'online'
    goOnline(state)
    await settled()
    expect(sent.at(0)?.opened).toMatchObject([{ id: 'W-1' }])
    delete window.prksOfflineRuntimeState
  })

  it('keeps an entry that came while a request ran, and sends it next', async () => {
    let release = (_: Response) => {}
    answer = () => new Promise((resolve) => { release = resolve })
    own().opened('work', 'W-1', 'One')
    await settled()
    own().opened('work', 'W-2', 'Two')
    await settled()
    expect(sent).toHaveLength(1)
    answer = () => Response.json({ ...server, records: [work('W-2'), work('W-1')] })
    release(Response.json({ ...server, records: [work('W-1')] }))
    await settled()
    expect(sent[1]?.opened?.map((row) => row.id)).toEqual(['W-2'])
    expect(ids()).toEqual(['W-2', 'W-1'])
  })

  it('takes no list of another account, and shows the own list only', async () => {
    server = { ...server, user_id: 'U-b', records: [work('W-9')] }
    await own().refresh()
    expect(ids()).toEqual([])
    offline()
    own().opened('work', 'W-1', 'One')
    account = { key: 'b', userId: 'U-b' }
    expect(ids()).toEqual([])
    expect(window.prksActivityStoredNames!('a').prefixes.some((prefix) =>
      Object.keys(localStorage).every((name) => name.startsWith(prefix)))).toBe(true)
  })

  it('drops what the server refuses for good', async () => {
    answer = () => Response.json({ error: 'type must be work or project.' }, { status: 400 })
    own().opened('work', 'W-1', 'One')
    await settled()
    answer = () => Response.json(server)
    sent = []
    await own().refresh()
    expect(sent).toEqual([null])
  })

  it('forgets a record whose deletion another tab sent', async () => {
    server.records = [{ ...work('P-1'), type: 'project' }, work('W-1')]
    await own().refresh()
    tellSync({ relayed: { acknowledged: true, operation: 'DELETE_PROJECT', op: { entity_id: 'P-1' } } })
    await settled()
    expect(ids()).toEqual(['W-1'])
  })

  it('takes no answer from before a deletion, and reads the list again', async () => {
    server.records = [work('W-1'), work('W-2')]
    await own().refresh()
    let reply!: () => void
    const old = structuredClone(server)
    answer = () => new Promise((resolve) => { reply = () => resolve(Response.json(old)) })
    void own().refresh()
    await settled()
    tellSync({ relayed: { acknowledged: true, operation: 'DELETE_WORK', op: { entity_id: 'W-1' } } })
    offline()
    reply()
    await settled()
    expect(ids()).toEqual(['W-2'])
    server.records = [work('W-2')]
    answer = () => Response.json(server)
    await own().refresh()
    expect(ids()).toEqual(['W-2'])
  })

  it('forgets a record whose deletion the server took', async () => {
    server.records = [work('W-1'), work('W-2')]
    await own().refresh()
    tellSync({ acknowledged: true, operation: 'DELETE_WORK', op: { entity_id: 'W-1' } })
    expect(ids()).toEqual(['W-2'])
  })
})

describe('the last searches', () => {
  it('hold each search once with its newest count', async () => {
    offline()
    own().searched(search('gap'), 4)
    own().searched(search('tides'), 1)
    own().searched(search('gap'), 5)
    expect(own().view().searches.map((row) => [row.search.q, row.results])).toEqual([['gap', 5], ['tides', 1]])
  })

  it('stay cleared while the server does not know it yet', async () => {
    server.searches = [found('gap')]
    await own().refresh()
    expect(queries()).toEqual(['gap'])
    offline()
    own().clearSearches()
    await settled()
    expect(queries()).toEqual([])
    own().searched(search('new'), 0)
    await settled()
    server.searches = [found('new')]
    answer = () => Response.json(server)
    sent = []
    goOnline('online')
    await settled()
    expect(sent[0]).toMatchObject({ cleared_age_ms: 0, searched: [{ results: 0, age_ms: 0 }] })
    expect(queries()).toEqual(['new'])
  })

  it('are not kept after the account asked for that, here and on the server', async () => {
    server.searches = [found('gap')]
    await own().refresh()
    offline()
    own().setKeepSearches(false)
    await settled()
    own().searched(search('other'), 1)
    expect(own().view()).toMatchObject({ searches: [], keepSearches: false })
    server = { ...server, searches: [], keep_searches: false }
    answer = () => Response.json(server)
    sent = []
    goOnline('online')
    await settled()
    expect(sent).toEqual([{ user_id: 'U-a', opened: [], searched: [], cleared_age_ms: 0, keep_searches: false, keep_age_ms: 0 }])
    expect(own().view().keepSearches).toBe(false)
  })

  it('are deleted when the switch goes off and on before the server hears of it', async () => {
    server.searches = [found('gap')]
    await own().refresh()
    offline()
    own().setKeepSearches(false)
    own().setKeepSearches(true)
    await settled()
    answer = () => Response.json({ ...server, searches: [] })
    sent = []
    goOnline('online')
    await settled()
    expect(sent).toEqual([{ user_id: 'U-a', opened: [], searched: [], cleared_age_ms: 0, keep_searches: true, keep_age_ms: 0 }])
  })

  it('keep a choice that came while a refused change ran', async () => {
    let refuse = (_response: Response) => {}
    answer = () => new Promise((resolve) => { refuse = resolve })
    own().searched(search('refused'), 1)
    await settled()
    own().setKeepSearches(false)
    refuse(Response.json({ error: 'q is too long.' }, { status: 400 }))
    answer = () => Response.json({ ...server, keep_searches: false })
    await settled()
    sent = []
    await own().refresh()
    expect(sent[0]).toMatchObject({ searched: [], keep_searches: false })
  })

  it('do not come back with an answer from before a clear in another tab', async () => {
    let late = (_response: Response) => {}
    answer = () => new Promise((resolve) => { late = resolve })
    const reading = own().refresh()
    await settled()
    const old = { ...server, searches: [found('gap')], changed_at: at(1) }
    localStorage.setItem('prks.activity.v1:a:own', JSON.stringify({ changedAt: at(2), searches: [], epoch: '1' }))
    late(Response.json(old))
    await reading
    expect(queries()).toEqual([])
  })

  it('and the opened records reach the server when the browser stores nothing', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError') })
    offline()
    own().opened('work', 'W-1', 'One')
    own().setKeepSearches(false)
    await settled()
    expect(own().view().keepSearches).toBe(false)
    answer = () => Response.json({ ...server, keep_searches: false })
    sent = []
    goOnline('online')
    await settled()
    expect(sent[0]).toMatchObject({ opened: [{ id: 'W-1' }], cleared_age_ms: 0, keep_searches: false })
    vi.restoreAllMocks()
  })
})
