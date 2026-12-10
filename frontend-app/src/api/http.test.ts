import { afterEach, describe, expect, it, vi } from 'vitest'
import { PrksApiError, isAbortError, prksApiRequest, prksCoordinatedMutation, serverExplanation } from './http'
import { installCoordinator, removeCoordinator } from './coordinator.fixtures'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('prksApiRequest', () => {
  it('returns parsed JSON and sends same-origin JSON headers', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(prksApiRequest('/api/diagnostics/performance')).resolves.toEqual({ ok: true })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/diagnostics/performance')
    expect(init.credentials).toBe('same-origin')
    expect((init.headers as Record<string, string>).Accept).toBe('application/json')
  })

  it('normalizes an error envelope without keeping the raw body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'unavailable', code: 'busy', secret: 'nope' }), { status: 503 })),
    )
    try {
      await prksApiRequest('/api/diagnostics/performance')
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(PrksApiError)
      const apiError = error as PrksApiError
      expect(apiError.status).toBe(503)
      expect(apiError.code).toBe('busy')
      expect(apiError.message).toBe('unavailable')
      expect(apiError.message).not.toContain('nope')
    }
  })

  it('tells a server explanation from text this client made up', async () => {
    const answer = async (response: Response): Promise<unknown> => {
      vi.stubGlobal('fetch', vi.fn(async () => response))
      return prksApiRequest('/api/works/import').catch((error: unknown) => error)
    }
    const proxy = await answer(new Response('<html>Too large</html>', { status: 413 }))
    expect(proxy).toBeInstanceOf(PrksApiError)
    expect((proxy as PrksApiError).local).toBe(true)
    expect(serverExplanation(proxy)).toBe('')
    const explained = await answer(new Response(JSON.stringify({ error: 'File too large.' }), { status: 413 }))
    expect(serverExplanation(explained)).toBe('File too large.')
    expect(serverExplanation(new PrksApiError('Could not read the answer.', 200, 'invalid_response'))).toBe('')
    expect(serverExplanation(new TypeError('Failed to fetch'))).toBe('')
  })

  it('passes AbortSignal through and does not wrap abort', async () => {
    const success = vi.fn()
    const failure = vi.fn()
    vi.stubGlobal('prksOfflineNoteRequestSuccess', success)
    vi.stubGlobal('prksOfflineNoteRequestFailure', failure)
    const controller = new AbortController()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        expect(init?.signal).toBe(controller.signal)
        throw new DOMException('Aborted', 'AbortError')
      }),
    )
    await expect(prksApiRequest('/api/diagnostics/performance', { signal: controller.signal })).rejects.toSatisfy(isAbortError)
    expect(success).not.toHaveBeenCalled()
    expect(failure).not.toHaveBeenCalled()
  })

  it('captures Vue reachability after asynchronous Library epoch preflight', async () => {
    let releaseEpoch: ((headers: Record<string, string>) => void) | undefined
    vi.stubGlobal('prksLibraryEpochHeaders', () => new Promise<Record<string, string>>(resolve => {
      releaseEpoch = resolve
    }))
    let generation = 10
    const success = vi.fn()
    vi.stubGlobal('prksOfflineRuntimeGeneration', () => generation)
    vi.stubGlobal('prksOfflineNoteRequestSuccess', success)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
    const pending = prksApiRequest('/api/works/W-1', { method: 'POST', body: '{}' })
    await vi.waitFor(() => expect(releaseEpoch).toBeDefined())
    generation = 11
    if (!releaseEpoch) throw new Error('Library epoch preflight was not called')
    releaseEpoch({ 'PRKS-Library-Epoch': '7' })
    await expect(pending).resolves.toEqual({})
    expect(success).toHaveBeenCalledWith(11)
    expect(success).toHaveBeenCalledTimes(1)
  })

  it('reports any resolved HTTP response as reachable and defers transport failure', async () => {
    const success = vi.fn()
    const failure = vi.fn()
    vi.stubGlobal('prksOfflineNoteRequestSuccess', success)
    vi.stubGlobal('prksOfflineNoteRequestFailure', failure)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 })),
    )
    await expect(prksApiRequest('/api/diagnostics/performance')).rejects.toBeInstanceOf(PrksApiError)
    expect(success).toHaveBeenCalledTimes(1)
    expect(failure).not.toHaveBeenCalled()

    success.mockClear()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    await expect(prksApiRequest('/api/diagnostics/performance')).rejects.toBeInstanceOf(TypeError)
    expect(success).not.toHaveBeenCalled()
    expect(failure).not.toHaveBeenCalled()
  })

  it('does not treat a managed PDF response as reachability', async () => {
    const success = vi.fn()
    const failure = vi.fn()
    vi.stubGlobal('prksOfflineNoteRequestSuccess', success)
    vi.stubGlobal('prksOfflineNoteRequestFailure', failure)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
    await expect(prksApiRequest('/api/assets/AS-item/content')).resolves.toEqual({})
    expect(success).not.toHaveBeenCalled()
    expect(failure).not.toHaveBeenCalled()
  })

  it('ignores missing reachability hooks', async () => {
    vi.stubGlobal('prksOfflineNoteRequestSuccess', undefined)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
    await expect(prksApiRequest('/api/diagnostics/performance')).resolves.toEqual({})
  })

  it('refuses a query string on the path', async () => {
    await expect(prksApiRequest('/api/diagnostics/performance?q=secret')).rejects.toBeInstanceOf(TypeError)
  })

  it('encodes query parameters passed separately from the path', async () => {
    const fetchMock = vi.fn(async () => new Response('[]', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await prksApiRequest('/api/publishers/R-1/aliases', {
      method: 'DELETE',
      query: { alias: 'A & B/é?' },
    })
    await prksApiRequest('/api/publishers', { query: {} })
    const urls = (fetchMock.mock.calls as unknown as [string][]).map((call) => call[0])
    expect(urls).toEqual(['/api/publishers/R-1/aliases?alias=A+%26+B%2F%C3%A9%3F', '/api/publishers'])
  })

  it('rejects paths that normalize outside /api/', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const rejected = [
      '/api/../x',
      '/api/%2e%2e/x',
      '/api/%2E%2E/x',
      '/api/foo/../../x',
      '/api/..',
      '/api/%2e%2e',
      '//evil.example/api/x',
      'https://evil.example/api/x',
      `${location.origin.replace(/:\d+$/, '')}:9/api/x`,
      '/api/diagnostics/performance#secret',
      '/\\api/../x',
    ]
    for (const path of rejected) {
      await expect(prksApiRequest(path), path).rejects.toBeInstanceOf(TypeError)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fetches the normalized pathname when it stays under /api/', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(prksApiRequest('/api/./diagnostics/performance')).resolves.toEqual({})
    await expect(prksApiRequest('/api/diagnostics/../diagnostics/performance')).resolves.toEqual({})
    await expect(prksApiRequest('/%2e%2e/api/diagnostics/performance')).resolves.toEqual({})
    const urls = (fetchMock.mock.calls as unknown as [string][]).map((call) => call[0])
    expect(urls).toEqual([
      '/api/diagnostics/performance',
      '/api/diagnostics/performance',
      '/api/diagnostics/performance',
    ])
  })

  it('sends the Library epoch on a mutation and notes it from every answer', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    const note = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('prksLibraryEpochHeaders', vi.fn(async () => ({ 'PRKS-Library-Epoch': '7' })))
    vi.stubGlobal('prksNoteLibraryEpoch', note)
    await prksApiRequest('/api/saved-views', { method: 'post', body: '{}' })
    await prksApiRequest('/api/saved-views')
    const [[, mutation], [, read]] = fetchMock.mock.calls as unknown as [string, RequestInit][]
    expect(mutation.method).toBe('POST')
    expect((mutation.headers as Record<string, string>)['PRKS-Library-Epoch']).toBe('7')
    expect((read.headers as Record<string, string>)['PRKS-Library-Epoch']).toBeUndefined()
    expect(note).toHaveBeenCalledTimes(2)
    const answers = await Promise.all(fetchMock.mock.results.map((result) => result.value))
    expect(note.mock.calls.map(([response]) => response)).toEqual(answers)
    expect(note.mock.calls[0][0]).not.toBe(note.mock.calls[1][0])
  })
})

describe('prksApiRequest upload progress', () => {
  class FakeXhr {
    static last: FakeXhr | null = null
    upload: { onprogress: ((event: { loaded: number; total: number; lengthComputable: boolean }) => void) | null } = { onprogress: null }
    headers: Record<string, string> = {}
    method = ''
    url = ''
    withCredentials = false
    status = 0
    responseText = ''
    sent: unknown = null
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    onabort: (() => void) | null = null
    constructor() { FakeXhr.last = this }
    open(method: string, url: string) { this.method = method; this.url = url }
    setRequestHeader(name: string, value: string) { this.headers[name] = value }
    getAllResponseHeaders() { return 'content-type: application/json\r\nprks-library-epoch: 3\r\n' }
    send(body: unknown) { this.sent = body }
    abort() { this.onabort?.() }
  }

  it('reports bytes sent and answers like fetch, epoch included', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
    vi.stubGlobal('prksLibraryEpochHeaders', async () => ({ 'PRKS-Library-Epoch': '3' }))
    const noted: (string | null)[] = []
    vi.stubGlobal('prksNoteLibraryEpoch', (response: Response) => noted.push(response.headers.get('PRKS-Library-Epoch')))
    const progress: number[][] = []
    const body = new Blob(['%PDF'], { type: 'application/pdf' })
    const pending = prksApiRequest('/api/processing-items', {
      method: 'POST', body, headers: { 'Idempotency-Key': 'k' }, onUploadProgress: (sent, total) => progress.push([sent, total]),
    })
    await vi.waitFor(() => expect(FakeXhr.last?.sent).toBe(body))
    const xhr = FakeXhr.last!
    expect(xhr.headers).toMatchObject({ 'Idempotency-Key': 'k', 'Content-Type': 'application/pdf', 'PRKS-Library-Epoch': '3' })
    xhr.upload.onprogress!({ loaded: 2, total: 4, lengthComputable: true })
    xhr.status = 201
    xhr.responseText = '{"ok":true}'
    xhr.onload!()
    await expect(pending).resolves.toEqual({ ok: true })
    expect(progress).toEqual([[2, 4]])
    expect(noted).toEqual(['3'])
  })

  it('keeps a refused upload an API error, and a network failure a transport error', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
    const body = new Blob(['x'], { type: 'application/pdf' })
    const refused = prksApiRequest('/api/processing-items', { method: 'POST', body, onUploadProgress: () => {} })
    await vi.waitFor(() => expect(FakeXhr.last?.sent).toBe(body))
    FakeXhr.last!.status = 415
    FakeXhr.last!.responseText = '{"error":"PROCESSING_NOT_A_PDF","code":"PROCESSING_NOT_A_PDF"}'
    FakeXhr.last!.onload!()
    await expect(refused).rejects.toMatchObject({ status: 415, code: 'PROCESSING_NOT_A_PDF' })
    FakeXhr.last = null
    const dropped = prksApiRequest('/api/processing-items', { method: 'POST', body, onUploadProgress: () => {} })
    await vi.waitFor(() => expect(FakeXhr.last?.sent).toBe(body))
    const last = FakeXhr.last!
    last.onerror!()
    await expect(dropped).rejects.toBeInstanceOf(TypeError)
  })
})

describe('prksCoordinatedMutation', () => {
  afterEach(() => {
    removeCoordinator()
  })

  it('sends JSON through the coordinator and parses the answer', async () => {
    const send = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    installCoordinator(send)
    await expect(prksCoordinatedMutation('/api/persons/P-1/merge', { body: '{"a":1}' })).resolves.toEqual({ ok: true })
    const [url, init] = send.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/persons/P-1/merge')
    expect(init.method).toBe('POST')
    expect(init.body).toBe('{"a":1}')
    expect(init.headers).toMatchObject({ Accept: 'application/json', 'Content-Type': 'application/json' })
  })

  it('keeps a refusal structured, with what readError took from it', async () => {
    installCoordinator(async () => new Response(JSON.stringify({
      error: 'Changed.', code: 'MERGE_PLAN_CHANGED', plan_token: 'b'.repeat(64), secret: 'x',
    }), { status: 409 }))
    const failure = await prksCoordinatedMutation('/api/persons/P-1/merge', {
      body: '{}', readError: (payload) => ({ token: (payload as { plan_token: string }).plan_token }),
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(PrksApiError)
    expect(failure).toMatchObject({ message: 'Changed.', status: 409, code: 'MERGE_PLAN_CHANGED',
      detail: { token: 'b'.repeat(64) } })
  })

  it.each([
    ['a network failure', async () => { throw new TypeError('Failed to fetch') }, TypeError],
    ['a 503', async () => new Response('', { status: 503 }), PrksApiError],
  ])('sends once and never retries after %s', async (_label, answer, kind) => {
    const send = vi.fn(answer)
    installCoordinator(send)
    await expect(prksCoordinatedMutation('/api/works/W-1/merge', { body: '{}' })).rejects.toBeInstanceOf(kind)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('refuses to send without the coordinator, or outside /api/', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(prksCoordinatedMutation('/api/works/W-1/merge')).rejects.toMatchObject({
      code: 'coordinator_unavailable',
    })
    installCoordinator(fetchMock)
    await expect(prksCoordinatedMutation('/elsewhere')).rejects.toBeInstanceOf(TypeError)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('queue-owned routes', () => {
  const projectPath = (projectId: string, rest = '') => `/api/projects/${encodeURIComponent(projectId)}${rest}`

  afterEach(() => {
    removeCoordinator()
  })

  it('refuses a direct Project or Passage write through either transport', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const send = vi.fn(async () => new Response('{}', { status: 200 }))
    installCoordinator(send)
    const refused = { code: 'queue_owned_route' }
    await expect(prksApiRequest(projectPath('P-1'), { method: 'PATCH', body: '{}' })).rejects.toMatchObject(refused)
    await expect(prksApiRequest(projectPath('P-1', '/links/L-1'), { method: 'delete' })).rejects.toMatchObject(refused)
    await expect(prksApiRequest('/api/works/W-1/passages', { method: 'POST', body: '{}' })).rejects.toMatchObject(refused)
    await expect(prksCoordinatedMutation('/api/projects', { body: '{}', requestKey: 'k' })).rejects.toMatchObject(refused)
    await expect(prksCoordinatedMutation('/api/passages/S-1', { method: 'PATCH', body: '{}' }))
      .rejects.toMatchObject(refused)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
  })

  it('sends reads of those routes and writes of other routes', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const send = vi.fn(async () => new Response('{}', { status: 200 }))
    installCoordinator(send)
    await prksApiRequest(projectPath('P-1'))
    await prksApiRequest('/api/works/W-1/passage-ids')
    await prksApiRequest('/api/works/W-1', { method: 'PATCH', body: '{}' })
    await prksCoordinatedMutation('/api/projectsearch', { body: '{}' })
    await prksCoordinatedMutation('/api/sync/operations', { body: '{}' })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(send).toHaveBeenCalledTimes(2)
  })
})
