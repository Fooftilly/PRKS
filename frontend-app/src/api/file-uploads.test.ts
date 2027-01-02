import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { uploadInParts, uploadName, type PartsWatch } from './file-uploads'
import { PrksApiError, prksApiRequest } from './http'

vi.mock('./http', async (original) => ({ ...await original<typeof import('./http')>(), prksApiRequest: vi.fn() }))

const PART = 4
/** As the server counts it. */
const crc32 = (text: string) => {
  let value = -1
  for (const byte of new TextEncoder().encode(text)) {
    value ^= byte
    for (let bit = 0; bit < 8; bit += 1) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0)
  }
  return ~value >>> 0
}
const DONE = { item: { id: 'PI-1' }, created: true }

/** A server that keeps parts. `fail` answers a request in place of it, once each. */
function server({ free = 1000, held = 0, limit = 1000, bytes = '0123456789' } = {}) {
  const at = { received: held, generation: held ? 'another' : null as string | null, bytes, finished: false, sent: [] as string[], checks: 0 }
  const fail: ((method: string, path: string) => Error | null)[] = []
  vi.mocked(prksApiRequest).mockImplementation(async (path, options = {}) => {
    const method = options.method ?? 'GET'
    options.signal?.throwIfAborted()
    const error = fail[0]?.(method, path)
    if (error) {
      fail.shift()
      throw error
    }
    if (path === '/api/storage-space') return { free_bytes: free, total_bytes: 10_000, part_bytes: PART, limits: { pdf: limit, sound: limit, video: limit, picture: limit, ebook: limit, text: limit, file: limit } }
    if (path.endsWith('/finish')) {
      const { size, generation } = JSON.parse(String(options.body)) as { size: number; generation: string }
      if (!at.finished && (at.received !== size || at.generation !== generation)) throw new PrksApiError('gone', 409, 'UPLOAD_NOT_THERE')
      Object.assign(at, { finished: true, received: 0 })
      at.sent.push('finish')
      return DONE
    }
    if (method === 'DELETE' && options.query?.generation === at.generation) at.received = 0
    if (method === 'PUT') {
      const { offset, generation, takes } = options.query!
      if (offset !== '0' && (offset !== String(at.received) || ![generation, takes].includes(at.generation!))) throw new PrksApiError('gone', 409, 'UPLOAD_NOT_THERE')
      at.generation = generation!
      at.bytes = at.bytes.slice(0, Number(offset)) + await (options.body as Blob).text()
      at.received = Number(options.query?.offset) + (options.body as Blob).size
      at.sent.push(options.query!.offset!)
    }
    if (options.query?.check) at.checks += 1
    return { received: at.received, busy: false, generation: at.generation, crc32: options.query?.check ? crc32(at.bytes.slice(0, at.received)) : null }
  })
  return { at, fail }
}

let uploads = 0
function start(file: File, signal = new AbortController().signal, key = `k-${uploads += 1}`) {
  const watch: PartsWatch = { room: vi.fn(), sent: vi.fn(), waiting: vi.fn(), finishing: vi.fn() }
  return { watch, done: uploadInParts(file, { key, signal, watch, readError: () => null }) }
}

const FILE = new File(['0123456789'], 'Tide.wav', { type: 'audio/wav', lastModified: 1 })

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('Uploads in parts', () => {
  it('sends the parts in order and then finishes', async () => {
    const { at } = server()
    const { watch, done } = start(FILE)
    await expect(done).resolves.toBe(DONE)
    expect(at.sent).toEqual(['0', '4', '8', 'finish'])
    expect(watch.sent).toHaveBeenLastCalledWith(10)
  })

  it('goes on after the bytes that an earlier attempt left', async () => {
    const { at } = server({ held: 8 })
    await start(FILE).done
    expect(at.sent).toEqual(['8', 'finish'])
  })

  it.each([8, 10])('starts again when the %i bytes on the server are of another file with the same upload name', async (held) => {
    const { at } = server({ held, bytes: '01xx456789' })
    await start(FILE).done
    expect(at.sent).toEqual(['0', '4', '8', 'finish'])
  })

  it('needs room only for the bytes that are still to come', async () => {
    const { at } = server({ held: 8, free: 2 })
    const { watch, done } = start(FILE)
    await expect(done).resolves.toBe(DONE)
    expect(at.sent).toEqual(['8', 'finish'])
    expect(watch.room).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ free_bytes: 2 }), 2)
  })

  it('waits for a lost connection, asks what arrived, and goes on', async () => {
    const { at, fail } = server()
    fail.push((method) => method === 'PUT' && at.received === 4 ? new TypeError('Failed to fetch') : null)
    const { watch, done } = start(FILE)
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.mocked(watch.waiting).mock.lastCall).toEqual([true])
    window.dispatchEvent(new Event('online'))
    await expect(done).resolves.toBe(DONE)
    expect([at.sent, at.checks]).toEqual([['0', '4', '8', 'finish'], 0])
    expect(vi.mocked(watch.waiting).mock.lastCall).toEqual([false])
  })

  it.each([new TypeError('Failed to fetch'), new PrksApiError('Busy', 503), new PrksApiError('Slow down', 429)])('waits also when the server does not say how much room it has (%s)', async (error) => {
    const { at, fail } = server()
    fail.push((_method, path) => path === '/api/storage-space' ? error : null)
    const { watch, done } = start(FILE)
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.mocked(watch.waiting).mock.lastCall).toEqual([true])
    await vi.advanceTimersByTimeAsync(5000)
    await expect(done).resolves.toBe(DONE)
    expect(at.sent).toEqual(['0', '4', '8', 'finish'])
  })

  it('does not send the file again when only the answer of the finish got lost', async () => {
    const { at, fail } = server({ held: 10 })
    fail.push((_method, path) => {
      if (!path.endsWith('/finish')) return null
      Object.assign(at, { finished: true, received: 0 })
      return new PrksApiError('Bad gateway', 502)
    })
    const { done } = start(FILE)
    await vi.advanceTimersByTimeAsync(5000)
    await expect(done).resolves.toBe(DONE)
    expect(at.sent).toEqual(['finish'])
  })

  it('asks for the item under the same key before it sends the file again, also on a full disk', async () => {
    server({ free: 10 })
    await start(FILE, undefined, 'again').done
    const now = server({ free: 0 })
    now.at.finished = true
    await expect(start(FILE, undefined, 'again').done).resolves.toBe(DONE)
    expect(now.at.sent).toEqual(['finish'])
  })

  it('sends the file again when the server does not have the item', async () => {
    server()
    await start(FILE, undefined, 'gone').done
    const { at } = server()
    const { done } = start(FILE, undefined, 'gone')
    await vi.advanceTimersByTimeAsync(5000)
    await expect(done).resolves.toBe(DONE)
    expect(at.sent).toEqual(['0', '4', '8', 'finish'])
  })

  it.each([
    [{ free: 9 }, 'STORAGE_FULL', 507],
    [{ limit: 9 }, 'PROCESSING_UPLOAD_TOO_LARGE', 413],
  ])('refuses a file that does not fit before a byte goes up (%o)', async (room, code, status) => {
    const { at } = server(room)
    await expect(start(FILE).done).rejects.toMatchObject({ code, status, local: false })
    expect(at.sent).toEqual([])
  })

  it('tells a full disk in the middle at once', async () => {
    const { fail } = server()
    fail.push((method) => method === 'PUT' ? new PrksApiError('The disk is full.', 507, 'STORAGE_FULL') : null)
    await expect(start(FILE).done).rejects.toMatchObject({ code: 'STORAGE_FULL' })
  })

  it('gives up when the server stays away', async () => {
    server()
    vi.mocked(prksApiRequest).mockImplementation(async (path) => {
      if (path === '/api/storage-space') return { free_bytes: 100, total_bytes: 100, part_bytes: 4, limits: { pdf: 99, sound: 99, video: 99, picture: 99, ebook: 99, text: 99, file: 99 } }
      throw new TypeError('Failed to fetch')
    })
    const failed = expect(start(FILE).done).rejects.toBeInstanceOf(TypeError)
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    await failed
  })

  it('stops, and removes what went up', async () => {
    const { at } = server()
    const stop = new AbortController()
    const { watch, done } = start(FILE, stop.signal)
    vi.mocked(watch.sent).mockImplementation((bytes) => {
      if (bytes === 4) stop.abort()
    })
    await expect(done).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(0)
    expect(at.received).toBe(0)
  })

  it('does not mix two files with the same upload name that go up at the same time', async () => {
    const { at, fail } = server()
    const first = new File(['0123456789'], 'Tide.wav', { type: 'audio/wav', lastModified: 1 })
    fail.push((method) => method === 'PUT' && at.received === 4 ? new TypeError('Failed to fetch') : null)
    const { done } = start(first)
    await vi.advanceTimersByTimeAsync(0)
    // The other one has sent as many bytes meanwhile.
    Object.assign(at, { generation: 'other', bytes: '01xx' })
    await vi.advanceTimersByTimeAsync(2000)
    await expect(done).resolves.toBe(DONE)
    expect([at.sent, at.bytes]).toEqual([['0', '0', '4', '8', 'finish'], '0123456789'])
  })

  it('finishes no other file when its own finish got lost', async () => {
    const { at, fail } = server()
    fail.push((_method, path) => {
      if (!path.endsWith('/finish')) return null
      Object.assign(at, { generation: 'other', bytes: '01xx456789' })
      return new TypeError('Failed to fetch')
    })
    const { done } = start(FILE)
    await vi.advanceTimersByTimeAsync(5000)
    await expect(done).resolves.toBe(DONE)
    expect([at.sent, at.bytes]).toEqual([['0', '4', '8', '0', '4', '8', 'finish'], '0123456789'])
  })

  it('cannot be stopped once the finish was sent, and tells the item also when its answer got lost', async () => {
    const { at, fail } = server()
    const stop = new AbortController()
    fail.push((_method, path) => {
      if (!path.endsWith('/finish')) return null
      stop.abort()
      Object.assign(at, { finished: true, received: 0 })
      return new TypeError('Failed to fetch')
    })
    const { watch, done } = start(FILE, stop.signal)
    await vi.advanceTimersByTimeAsync(5000)
    await expect(done).resolves.toBe(DONE)
    expect(vi.mocked(watch.finishing).mock.calls).toEqual([[true]])
    expect(at.sent).toEqual(['0', '4', '8', 'finish'])
  })

  it('names the same file the same way, and another one differently', async () => {
    vi.useRealTimers()
    const copy = new File(['0123456789'], 'Tide.wav', { type: 'audio/wav', lastModified: 1 })
    const other = new File(['0123456780'], 'Tide.wav', { type: 'audio/wav', lastModified: 1 })
    expect(await uploadName(copy)).toBe(await uploadName(FILE))
    expect(await uploadName(other)).not.toBe(await uploadName(FILE))
    expect(await uploadName(FILE)).toMatch(/^[A-Za-z0-9._:-]{1,128}$/)
  })
})
