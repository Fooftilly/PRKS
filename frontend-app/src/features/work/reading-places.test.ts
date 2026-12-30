import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerReadingPlaces } from './reading-places'

const NOW = Date.parse('2026-05-01T10:00:00.000Z')
const at = (minutes: number) => `${new Date(NOW + minutes * 60_000).toISOString().slice(0, -1)}000Z`
const FILE = 'AS-1'
const key = (account: string, file = FILE) => `prks.readingPlace.v1:${account}:${file}`

let account: { key: string, userId: string } | null
let removals: number
let epoch: string
let session: string
let answer: (body: { page: number, age_ms: number }, url: string) => Response | Promise<Response>
let sent: { url: string, page: number, age_ms: number, user_id: string, keepalive: boolean | undefined }[]
let goOnline: (state: string) => void
let tellScope: (event: { type?: string }) => void
let stop: () => void

const kept = (page: number, minutes = 0) => Response.json({ page, read_at: at(minutes) })
const stored = (name = key('a')) => JSON.parse(localStorage.getItem(name) ?? 'null') as Record<string, unknown> | null
const settled = () => vi.advanceTimersByTimeAsync(0)

/** Opens PRKS, as after a reload. */
async function start(): Promise<void> {
  stop = registerReadingPlaces(window)
  await settled()
}

beforeEach(async () => {
  vi.useFakeTimers({ now: NOW })
  localStorage.clear()
  account = { key: 'a', userId: 'U-a' }
  removals = 0
  epoch = '1'
  session = 'same'
  sent = []
  answer = ({ page }) => kept(page)
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { page: number, age_ms: number, user_id: string }
    sent.push({ url, ...body, keepalive: init.keepalive })
    return answer(body, url)
  }))
  window.prksBrowserScope = { current: () => account, resolve: async () => account, pageEpoch: () => epoch, verify: async () => session,
    subscribe: (listener) => { tellScope = listener; return () => {} } }
  window.prksScopeRemovalGeneration = () => removals
  window.prksOfflineRuntimeSubscribe = (listener) => { goOnline = listener; return () => {} }
  window.prksGetPdfRememberLastPageEnabled = () => true
  await start()
})
afterEach(() => {
  stop()
  for (const name of ['prksBrowserScope', 'prksScopeRemovalGeneration', 'prksOfflineRuntimeSubscribe',
    'prksGetPdfRememberLastPageEnabled', 'prksReadingPlaces', 'prksReadingPlaceStoredNames'] as const) delete window[name]
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const open = (server?: { page: number, read_at: string } | null) => window.prksReadingPlaces!.open(FILE, server)
const save = (page: number, turnedAt: number | null = Date.now()) => window.prksReadingPlaces!.save(FILE, { page, zoom: 1.5, spread: 'two' }, turnedAt)
const offline = () => { answer = () => Promise.reject(new TypeError('offline')) }

describe('the page where a PDF opens', () => {
  it('comes from the server in a browser that never showed the file', () => {
    expect(open(null)).toBeNull()
    expect(open({ page: 12, read_at: at(-5) })).toMatchObject({ page: 12 })
  })

  it('is sent with every save, also while the tab closes and no session read can answer any more', async () => {
    window.prksBrowserScope!.verify = () => new Promise(() => {})
    save(7)
    await settled()
    expect(sent).toEqual([{ url: '/api/assets/AS-1/reading-place', user_id: 'U-a', page: 7, age_ms: 0, keepalive: true }])
    expect(open({ page: 7, read_at: at(0) })).toMatchObject({ page: 7, zoom: 1.5, spread: 'two' })
  })

  it('is as old as its turn, however long the reader waited for more turns', async () => {
    save(7, Date.now() - 900)
    await settled()
    expect(sent).toMatchObject([{ page: 7, age_ms: 900 }])
  })

  it('is the one that was turned last, also when an older turn of another tab is saved later', async () => {
    offline()
    const now = Date.now()
    save(8, now)
    save(7, now - 500)
    await settled()
    expect(open(null)).toMatchObject({ page: 8 })
    sent.length = 0
    answer = () => kept(8, 1)
    goOnline('online')
    await settled()
    expect(sent.map(({ page }) => page)).toEqual([8])
  })

  it('is the one of the other device when that read later, with the zoom of this browser', async () => {
    save(7)
    await settled()
    expect(open({ page: 30, read_at: at(3) })).toMatchObject({ page: 30, zoom: 1.5, spread: 'two' })
    save(31)
    answer = () => kept(31, 4)
    await settled()
    // An older copy of the record, kept for offline use.
    expect(open({ page: 7, read_at: at(0) })).toMatchObject({ page: 31 })
  })

  it('gets its new number when only the order of the pictures changed', async () => {
    save(3)
    await settled()
    expect(open({ page: 2, read_at: at(0).replace('000Z', '001Z') })!.page).toBe(2)
  })

  it('names its picture until the server has it, and then takes the number of the server', async () => {
    offline()
    window.prksReadingPlaces!.save(FILE, { page: 2, picture: 'B' }, Date.now())
    await settled()
    expect(open({ page: 1, read_at: at(-60) })).toMatchObject({ page: 2, picture: 'B' })
    answer = () => kept(3, 1)
    goOnline('online')
    await settled()
    expect(sent.at(-1)!.url).toBe('/api/assets/B/reading-place')
    expect(open(null)!.page).toBe(3)
    expect(open(null)!.picture).toBeUndefined()
  })

  it('is not moved by opening the file or by a change of the zoom', async () => {
    save(1, null)
    await settled()
    expect(sent).toEqual([])
    expect(open({ page: 30, read_at: at(-90) })).toMatchObject({ page: 30, zoom: 1.5 })
    window.prksReadingPlaces!.save(FILE, { page: 30, zoom: 'fit-width' }, null)
    await settled()
    expect(sent).toEqual([])
    expect(open({ page: 40, read_at: at(-80) })).toMatchObject({ page: 40, zoom: 'fit-width' })
    save(1)
    await settled()
    expect(sent.map(({ page }) => page)).toEqual([1])
  })

  it('stays the one of the newer tab when an older tab changes its zoom', async () => {
    save(20)
    await settled()
    window.prksReadingPlaces!.save(FILE, { page: 5, zoom: 2 }, null)
    await settled()
    expect(sent.map(({ page }) => page)).toEqual([20])
    expect(open(null)).toMatchObject({ page: 20, zoom: 2 })
  })

  it('takes the newer page when the server refuses an older one', async () => {
    offline()
    save(7)
    await settled()
    answer = () => kept(30, 5)
    goOnline('online')
    await settled()
    expect(open({ page: 2, read_at: at(-60) }), 'the record of the file is older than the answer').toMatchObject({ page: 30 })
    expect(open({ page: 30, read_at: at(5) })).toMatchObject({ page: 30 })
  })
})

describe('without a connection', () => {
  it('stays in this browser and goes out with its age when the connection returns', async () => {
    offline()
    save(7)
    await settled()
    vi.setSystemTime(NOW + 90_000)
    expect(open({ page: 2, read_at: at(-60) })).toMatchObject({ page: 7 })
    answer = ({ page }) => kept(page)
    sent = []
    goOnline('offline')
    await settled()
    expect(sent).toEqual([])
    goOnline('online')
    goOnline('online')
    await settled()
    expect(sent.map(({ page, age_ms }) => [page, age_ms])).toContainEqual([7, 90_000])
    sent = []
    goOnline('online')
    await settled()
    expect(sent).toEqual([])
  })

  it('makes PRKS look for the server, whose return sends the page', async () => {
    const failed = window.prksOfflineNoteRequestFailure = vi.fn()
    offline()
    save(7)
    await settled()
    save(8)
    await settled()
    delete window.prksOfflineNoteRequestFailure
    expect(failed).toHaveBeenCalledTimes(2)
    expect(sent.map(({ page }) => page)).toEqual([7, 8])
  })

  it('goes out when PRKS opens again, file by file, and a file that is gone is not asked twice', async () => {
    offline()
    save(7)
    window.prksReadingPlaces!.save('AS-2', { page: 3 }, Date.now())
    await settled()
    answer = ({ page }, url) => (url.includes('AS-1') ? Response.json({ error: 'PDF not found' }, { status: 404 }) : kept(page))
    sent = []
    await start()
    expect(sent.map(({ page }) => page).sort()).toEqual([3, 7])
    sent = []
    await start()
    expect(sent).toEqual([])
  })

  it('is not lost when the clock of this device is behind the server', async () => {
    vi.setSystemTime(NOW - 60 * 60_000)
    offline()
    save(7)
    await settled()
    expect(open({ page: 30, read_at: at(-10) })).toMatchObject({ page: 7 })
    vi.setSystemTime(NOW - 55 * 60_000)
    answer = ({ page }) => kept(page, 5)
    sent = []
    goOnline('online')
    await settled()
    expect(sent).toMatchObject([{ page: 7, age_ms: 5 * 60_000 }])
    expect(open({ page: 7, read_at: at(5) })).toMatchObject({ page: 7 })
  })

  it('does not reach a Library that was restored since', async () => {
    offline()
    save(7)
    await settled()
    sent = []
    answer = ({ page }) => kept(page)
    epoch = '2'
    await start()
    expect(sent).toEqual([])
    expect(open({ page: 3, read_at: at(-600) })).toMatchObject({ page: 3 })
  })

  it('sends the newer page after the running request, and of several only the last', async () => {
    let reply = (_response: Response): void => {}
    answer = () => new Promise((resolve) => { reply = resolve })
    save(7)
    await settled()
    save(8)
    save(9)
    await settled()
    expect(sent.map(({ page }) => page)).toEqual([7])
    answer = ({ page }) => kept(page, 1)
    reply(kept(7))
    await settled()
    expect(sent.map(({ page }) => page)).toEqual([7, 9])
    expect(stored()).toMatchObject({ page: 9, unsent: false })
  })

  it('sends the last page while the tab closes, also when an earlier one is on its way', async () => {
    const signals: (AbortSignal | null | undefined)[] = []
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)) as typeof sent[number])
      signals.push(init.signal)
      return new Promise(() => {})
    }))
    save(7)
    await settled()
    save(8)
    // The reader saves its last page in a listener of the same event.
    const flush = () => save(9)
    window.addEventListener('pagehide', flush)
    window.dispatchEvent(new Event('pagehide'))
    window.removeEventListener('pagehide', flush)
    await settled()
    expect(sent.map(({ page }) => page).at(-1)).toBe(9)
    expect(signals[0]?.aborted).toBe(true)
  })

  it('goes out when the same account signs in again', async () => {
    answer = () => Response.json({ error: 'not_authenticated' }, { status: 401 })
    save(7)
    await settled()
    answer = ({ page }) => kept(page)
    tellScope({ type: 'signed-in' })
    await settled()
    expect(sent.map(({ page }) => page)).toEqual([7, 7])
    expect(stored()).toMatchObject({ page: 7, unsent: false })
  })

  it.each([0, 1000])('keeps a page that was read %i ms later, while the last one was on its way', async (later) => {
    let reply = (_response: Response): void => {}
    answer = () => new Promise((resolve) => { reply = resolve })
    save(7)
    await settled()
    vi.setSystemTime(NOW + later)
    const first = reply
    offline()
    save(8)
    first(kept(7))
    await settled()
    expect(stored()).toMatchObject({ page: 8, unsent: true })
  })
})

describe('the copy in this browser', () => {
  it('belongs to one account, and sign-out names it', async () => {
    offline()
    save(7)
    await settled()
    account = { key: 'b', userId: 'U-b' }
    expect(open(null)).toBeNull()
    sent = []
    goOnline('online')
    await settled()
    expect(sent).toEqual([])
    expect(window.prksReadingPlaceStoredNames!('a').prefixes.some((prefix) => key('a').startsWith(prefix))).toBe(true)
  })

  it('does not reach the account that signed in through another tab', async () => {
    answer = () => Response.json({ error: 'Another account read this page.' }, { status: 409 })
    save(7)
    await settled()
    expect(sent.map(({ user_id }) => user_id)).toEqual(['U-a'])
    expect(stored()).toMatchObject({ page: 7, unsent: true })
  })

  it('stays unsent when the file is unknown because the session has another Library now', async () => {
    session = 'changed'
    answer = () => Response.json({ error: 'PDF not found' }, { status: 404 })
    save(7)
    await settled()
    expect(stored()).toMatchObject({ page: 7, unsent: true })
  })

  it('is not written after another tab removed the data of the account', () => {
    removals += 1
    save(7)
    expect(stored()).toBeNull()
  })

  it('is not sent while PRKS shall not remember pages', async () => {
    offline()
    save(7)
    await settled()
    window.prksGetPdfRememberLastPageEnabled = () => false
    sent = []
    goOnline('online')
    await settled()
    expect(sent).toEqual([])
  })

  it('ignores a damaged entry', () => {
    for (const raw of ['{', '[]', '{"page":0}', '{"page":"x"}']) {
      localStorage.setItem(key('a'), raw)
      expect(open(null)).toBeNull()
    }
    localStorage.setItem(key('a'), '{"page":4,"epoch":"1","zoom":-1,"spread":"three"}')
    expect(open(null)).toMatchObject({ page: 4 })
    expect(open(null)).not.toHaveProperty('zoom')
  })
})
