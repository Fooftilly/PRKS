import { afterEach, describe, expect, it, vi } from 'vitest'
import { QueryObserver } from '@tanstack/vue-query'
import { PrksApiError } from '../../api/http'
import { listSavedViews, type SavedView } from '../../api/saved-views'
import { createPrksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'
import { savedViewActionMessage, savedViewRecords, SavedViewOfflineRefusal } from './records'

afterEach(() => {
  vi.unstubAllGlobals()
  delete window.prksOfflineGuardMutation
  delete window.prksReportClientError
})

const SEARCH = { mode: 'all', q: 'x', tag: '', author: '', publisher: '', copy_kind: '', copy_place: '' } as const
function view(id: string, name: string): SavedView {
  return { id, name, search: { ...SEARCH }, revision: 0, created_at: null, updated_at: null }
}

/** A server that commits each write before answering it with `reply`. */
function committingServer(reply: () => Response) {
  const views = [view('SV-0', 'Old')]
  const requests: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET'
      requests.push(`${method} ${url}`)
      if (method === 'GET') return new Response(JSON.stringify(views), { status: 200 })
      views.push(view('SV-1', 'New'))
      return reply()
    }),
  )
  return requests
}

describe('Saved View records', () => {
  it('sends a create under its request key and closes that key past the offline guard (#822)', async () => {
    const created = view('SV-1', 'New')
    const sent: { url: string; key: string | null }[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      sent.push({ url, key: new Headers(init.headers).get('PRKS-Request-Key') })
      if ((init.method ?? 'GET') === 'GET') return new Response(JSON.stringify([created]), { status: 200 })
      if (url.endsWith('/close')) {
        return new Response(JSON.stringify({ request_key: 'K1', outcome: 'committed', route: 'POST /api/saved-views', response: created }), { status: 200 })
      }
      return new Response(JSON.stringify(created), { status: 201 })
    }))
    const records = savedViewRecords(createPrksQueryClient())
    await expect(records.create({ name: 'New', search: { ...SEARCH } }, 'K1')).resolves.toEqual(created)
    const guard = vi.fn(() => true)
    window.prksOfflineGuardMutation = guard
    await expect(records.closeCreate('K1')).resolves.toEqual(created)
    expect(guard).not.toHaveBeenCalled()
    expect(sent.filter((one) => !one.url.endsWith('/api/saved-views') || one.key)).toEqual([
      { url: '/api/saved-views', key: 'K1' },
      { url: '/api/request-outcomes/K1/close', key: null },
    ])
  })

  it('reads a closed create as no view', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit = {}) => {
      if ((init.method ?? 'GET') === 'GET') return new Response(JSON.stringify([]), { status: 200 })
      return new Response(JSON.stringify({ request_key: 'K2', outcome: 'closed' }), { status: 200 })
    }))
    await expect(savedViewRecords(createPrksQueryClient()).closeCreate('K2')).resolves.toBeNull()
  })

  it('reads through the shared cache: concurrent reads share a request, and each new read asks the server', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify([view('SV-0', 'Old')]), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const records = savedViewRecords(createPrksQueryClient())
    await Promise.all([records.list(), records.list()])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await records.list()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('answers null for a missing view without reporting a failure', async () => {
    const report = vi.fn()
    window.prksReportClientError = report
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Saved View not found.' }), { status: 404 })))
    await expect(savedViewRecords(createPrksQueryClient()).get('SV-9')).resolves.toBeNull()
    expect(report).not.toHaveBeenCalled()
  })

  it('reports a failed list or record read under the Saved Views source, with no id', async () => {
    const report = vi.fn()
    window.prksReportClientError = report
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ id: 'SV-1' }), { status: 200 })))
    const records = savedViewRecords(createPrksQueryClient())
    await expect(records.get('SV-1')).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(records.list()).rejects.toMatchObject({ code: 'invalid_response' })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'boom' }), { status: 500 })))
    await expect(records.get('SV-2')).rejects.toMatchObject({ status: 500 })
    await expect(records.list()).rejects.toMatchObject({ status: 500 })
    expect(report.mock.calls).toEqual(
      Array.from({ length: 4 }, () => [{ kind: 'api_client_error', source: 'saved-views.fetch' }]),
    )
  })

  it.each([
    ['a malformed reply', () => new Response(JSON.stringify({ id: 'SV-1' }), { status: 201 })],
    ['a server error', () => new Response(JSON.stringify(null), { status: 500 })],
    [
      'a lost reply',
      () => {
        throw new TypeError('Failed to fetch')
      },
    ],
  ])('refetches the list after a write that may have committed but got %s', async (_label, reply) => {
    const requests = committingServer(reply)
    const client = createPrksQueryClient()
    const observer = new QueryObserver(client, {
      queryKey: prksQueryKeys.savedViews.list(),
      queryFn: ({ signal }) => listSavedViews(signal),
      retry: false,
    })
    const unsubscribe = observer.subscribe(() => {})
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toHaveLength(1))
    await expect(savedViewRecords(client).create({ name: 'New', search: { ...SEARCH } }, 'K1')).rejects.toBeDefined()
    await vi.waitFor(() =>
      expect(observer.getCurrentResult().data?.map((row) => row.id)).toEqual(['SV-0', 'SV-1']))
    expect(requests).toEqual(['GET /api/saved-views', 'POST /api/saved-views', 'GET /api/saved-views'])
    unsubscribe()
  })

  it('answers and tells its listeners when the write does, while the list read after it still waits', async () => {
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET'
      requests.push(method)
      if (method !== 'GET') return Promise.resolve(new Response(JSON.stringify({ status: 'deleted' }), { status: 200 }))
      return requests.length === 1 ? Promise.resolve(new Response('[]', { status: 200 })) : new Promise(() => {})
    }))
    const client = createPrksQueryClient()
    const observer = new QueryObserver(client, {
      queryKey: prksQueryKeys.savedViews.list(),
      queryFn: ({ signal }) => listSavedViews(signal),
    })
    const unsubscribe = observer.subscribe(() => {})
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual([]))
    const told = vi.fn()
    const stop = savedViewRecords(client).onWrite(told)
    await savedViewRecords(client).remove('SV-1')
    expect(told).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(requests).toEqual(['GET', 'DELETE', 'GET']))
    stop()
    unsubscribe()
  })

  it('invalidates every Saved Views read after a successful write and does not retry a write', async () => {
    const client = createPrksQueryClient()
    client.setQueryData(prksQueryKeys.savedViews.list(), [])
    client.setQueryData(prksQueryKeys.savedViews.detail('SV-1'), view('SV-1', 'Old'))
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ status: 'deleted' }), { status: 200 })))
    await savedViewRecords(client).remove('SV-1')
    expect(client.getQueryState(prksQueryKeys.savedViews.list())?.isInvalidated).toBe(true)
    expect(client.getQueryState(prksQueryKeys.savedViews.detail('SV-1'))?.isInvalidated).toBe(true)

    const failing = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    vi.stubGlobal('fetch', failing)
    await expect(savedViewRecords(client).remove('SV-1')).rejects.toBeInstanceOf(TypeError)
    expect(failing).toHaveBeenCalledTimes(1)
  })

  it('sends nothing when the offline guard refuses a write', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const guard = vi.fn(() => true)
    window.prksOfflineGuardMutation = guard
    await expect(
      savedViewRecords(createPrksQueryClient()).update('SV-1', { name: 'x', search: { ...SEARCH } }, 0),
    ).rejects.toBeInstanceOf(SavedViewOfflineRefusal)
    expect(guard).toHaveBeenCalledWith('Saved Views require a connection to PRKS.')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('words a failure from the server text, the offline refusal, or the action fallback', () => {
    expect(savedViewActionMessage(new PrksApiError('Name is required.', 400), 'Could not save view.')).toBe(
      'Name is required.',
    )
    expect(
      savedViewActionMessage(new PrksApiError('PRKS could not complete the request.', 500, null, null, true), 'Could not save view.'),
    ).toBe('Could not save view.')
    expect(savedViewActionMessage(new TypeError('Failed to fetch'), 'Could not save view.')).toBe('Could not save view.')
    expect(savedViewActionMessage(new SavedViewOfflineRefusal(), 'Could not save view.')).toBe(
      'Requires a connection to PRKS.',
    )
  })

  it('tells write listeners after any sent write invalidated, from any instance, until they unsubscribe', async () => {
    const client = createPrksQueryClient()
    client.setQueryData(prksQueryKeys.savedViews.list(), [])
    const seen: boolean[] = []
    const stop = savedViewRecords(client).onWrite(() => {
      seen.push(client.getQueryState(prksQueryKeys.savedViews.list())?.isInvalidated === true)
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(null), { status: 500 })))
    await expect(savedViewRecords(client).remove('SV-1')).rejects.toBeDefined()
    expect(seen).toEqual([true])
    stop()
    await expect(savedViewRecords(client).remove('SV-1')).rejects.toBeDefined()
    expect(seen).toEqual([true])
  })

  function heldRead() {
    const signals: AbortSignal[] = []
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit = {}) => {
        if (init.signal) signals.push(init.signal)
        await gate
        if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError')
        return new Response(JSON.stringify(view('SV-1', 'Held')), { status: 200 })
      }),
    )
    return { signals, release: () => release() }
  }

  it('cancels a record read when its only reader leaves, and reports nothing', async () => {
    const report = vi.fn()
    window.prksReportClientError = report
    const server = heldRead()
    const client = createPrksQueryClient()
    const route = new AbortController()
    const read = savedViewRecords(client).get('SV-1', route.signal)
    await vi.waitFor(() => expect(server.signals).toHaveLength(1))
    route.abort()
    await expect(read).rejects.toMatchObject({ name: 'AbortError' })
    expect(server.signals[0].aborted).toBe(true)
    server.release()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(client.getQueryState(prksQueryKeys.savedViews.detail('SV-1'))?.fetchStatus).toBe('idle')
    expect(report).not.toHaveBeenCalled()
    await expect(savedViewRecords(client).get('SV-1', AbortSignal.abort())).rejects.toMatchObject({
      name: 'AbortError',
    })
  })

  it('keeps a shared record read for the reader that is still waiting', async () => {
    const server = heldRead()
    const client = createPrksQueryClient()
    const records = savedViewRecords(client)
    const leaving = new AbortController()
    const left = records.get('SV-1', leaving.signal)
    const staying = records.get('SV-1')
    await vi.waitFor(() => expect(server.signals).toHaveLength(1))
    leaving.abort()
    await expect(left).rejects.toMatchObject({ name: 'AbortError' })
    expect(server.signals[0].aborted).toBe(false)
    server.release()
    await expect(staying).resolves.toMatchObject({ id: 'SV-1', name: 'Held' })
  })

  /** One stored view that PATCH renames and DELETE removes; POST adds another. */
  function viewServer() {
    let stored: SavedView | null = view('SV-1', 'First')
    let failReads = false
    let gate: Promise<void> | null = null
    let reads = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET'
        if (method === 'GET') {
          reads += 1
          // The server answers from the state it read when the request arrived.
          const seen = stored
          if (gate) await gate
          if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError')
          if (failReads) return new Response(JSON.stringify(null), { status: 500 })
          if (!seen) return new Response(JSON.stringify({ error: 'Saved View not found.' }), { status: 404 })
          return new Response(JSON.stringify(seen), { status: 200 })
        }
        if (method === 'POST') return new Response(JSON.stringify(view('SV-2', 'Other')), { status: 201 })
        if (method === 'DELETE') {
          stored = null
          return new Response(JSON.stringify({ status: 'deleted' }), { status: 200 })
        }
        const body = JSON.parse(String(init.body)) as { name: string }
        stored = { ...view('SV-1', body.name), updated_at: '2026-10-03 12:00:00' }
        expect(url).toBe('/api/saved-views/SV-1')
        return new Response(JSON.stringify(stored), { status: 200 })
      }),
    )
    return {
      failReads: () => {
        failReads = true
      },
      /** Hold every GET until the returned release is called. */
      holdReads: () => {
        let release: () => void = () => {}
        gate = new Promise((resolve) => {
          release = resolve
        })
        return () => {
          gate = null
          release()
        }
      },
      reads: () => reads,
    }
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

  it('follows a painted record: quiet for unrelated writes, once for a rename made elsewhere', async () => {
    viewServer()
    const client = createPrksQueryClient()
    const detail = savedViewRecords(client)
    const painted = await detail.get('SV-1')
    const route = new AbortController()
    const changed = vi.fn()
    detail.follow(painted!, route.signal, changed)

    const elsewhere = savedViewRecords(client)
    await elsewhere.create({ name: 'Other', search: { ...SEARCH } }, 'K1')
    await settle()
    expect(changed).not.toHaveBeenCalled()

    await elsewhere.update('SV-1', { name: 'Renamed', search: { ...SEARCH } }, 0)
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1))
    await elsewhere.update('SV-1', { name: 'Again', search: { ...SEARCH } }, 0)
    await settle()
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('follows a painted record to its deletion or a failed re-read', async () => {
    const server = viewServer()
    const client = createPrksQueryClient()
    const records = savedViewRecords(client)
    const painted = (await records.get('SV-1'))!

    const deleted = vi.fn()
    records.follow(painted, new AbortController().signal, deleted)
    await records.remove('SV-1')
    await vi.waitFor(() => expect(deleted).toHaveBeenCalledTimes(1))

    server.failReads()
    const failed = vi.fn()
    records.follow(painted, new AbortController().signal, failed)
    await records.create({ name: 'Other', search: { ...SEARCH } }, 'K1')
    await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1))
  })

  it('stops following when its route signal aborts, including a re-read in flight', async () => {
    const server = viewServer()
    const client = createPrksQueryClient()
    const records = savedViewRecords(client)
    const painted = (await records.get('SV-1'))!
    const route = new AbortController()
    const changed = vi.fn()
    records.follow(painted, route.signal, changed)
    const release = server.holdReads()
    await records.update('SV-1', { name: 'Renamed', search: { ...SEARCH } }, 0)
    await vi.waitFor(() => expect(server.reads()).toBe(2))
    route.abort()
    release()
    await settle()
    await records.update('SV-1', { name: 'Again', search: { ...SEARCH } }, 0)
    await settle()
    expect(changed).not.toHaveBeenCalled()

    const gone = vi.fn()
    records.follow(painted, AbortSignal.abort(), gone)
    await records.remove('SV-1')
    await settle()
    expect(gone).not.toHaveBeenCalled()
  })

  it('checks once on attach when a write landed while the record was being read', async () => {
    const server = viewServer()
    const client = createPrksQueryClient()
    const records = savedViewRecords(client)
    const release = server.holdReads()
    const read = records.get('SV-1')
    await vi.waitFor(() => expect(server.reads()).toBe(1))
    await records.update('SV-1', { name: 'Renamed', search: { ...SEARCH } }, 0)
    release()
    const painted = (await read)!
    expect(painted.name).toBe('First')
    const changed = vi.fn()
    records.follow(painted, new AbortController().signal, changed)
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1))
  })

  it('checks once on attach when a write landed after the read but before the follow', async () => {
    viewServer()
    const records = savedViewRecords(createPrksQueryClient())
    const painted = (await records.get('SV-1'))!
    await records.remove('SV-1')
    const changed = vi.fn()
    records.follow(painted, new AbortController().signal, changed)
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1))
  })

  it('does not re-read on attach when no write was sent since the read began', async () => {
    const server = viewServer()
    const records = savedViewRecords(createPrksQueryClient())
    await records.create({ name: 'Other', search: { ...SEARCH } }, 'K1')
    const painted = (await records.get('SV-1'))!
    const reads = server.reads()
    const changed = vi.fn()
    records.follow(painted, new AbortController().signal, changed)
    await settle()
    expect(server.reads()).toBe(reads)
    expect(changed).not.toHaveBeenCalled()
  })

  it('reads again when a read joins a request that began before a write settled', async () => {
    let names = ['First']
    let gate: Promise<void> | null = null
    let listGets = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET'
        if (method === 'GET') {
          const seen = names
          if (url === '/api/saved-views') listGets += 1
          if (gate) await gate
          if (url === '/api/saved-views') return new Response(JSON.stringify(seen.map((n) => view('SV-1', n))), { status: 200 })
          return new Response(JSON.stringify(view('SV-1', seen[0])), { status: 200 })
        }
        names = ['Renamed']
        return new Response(JSON.stringify(view('SV-1', 'Renamed')), { status: 200 })
      }),
    )
    const records = savedViewRecords(createPrksQueryClient())
    let release: () => void = () => {}
    gate = new Promise((resolve) => {
      release = resolve
    })
    // A list request and a record request start before the write.
    const earlyList = records.list()
    const earlyRecord = records.get('SV-1')
    await vi.waitFor(() => expect(listGets).toBe(1))
    gate = null
    await records.update('SV-1', { name: 'Renamed', search: { ...SEARCH } }, 0)
    // Reads asked for after the write join those requests, then read again.
    const lateList = records.list()
    const lateRecord = records.get('SV-1')
    release()
    expect((await earlyList)[0].name).toBe('First')
    expect((await earlyRecord)?.name).toBe('First')
    expect((await lateList)[0].name).toBe('Renamed')
    expect((await lateRecord)?.name).toBe('Renamed')
  })
})
