/**
 * Where this account stopped in each PDF (#730). The server keeps the page, so
 * another browser opens the file there. This browser keeps a copy with the
 * zoom and the layout, which belong to its screen, and the pages that the
 * server did not get yet: they go out when the connection returns or when PRKS
 * opens again. The newest page wins, and the server decides which one that is:
 * its clock and the clock of this device can differ.
 */
import { noteFinalPrksTransportFailure, PrksApiError } from '../../api/http'
import { saveReadingPlace } from '../../api/reading-place'
import type { ReadingPlace } from '../../api/generated/openapi'

const STORE_PREFIX = 'prks.readingPlace.v1:'

export interface ReadingView {
  page: number
  zoom?: number | 'fit-width' | 'fit-page'
  spread?: 'one' | 'two' | 'cover'
  /** The picture that `page` counts: another member can change the order. Only until the server has it. */
  picture?: string
}

interface Held extends ReadingView {
  /** When the page was read, by the clock of this device. */
  at: number
  unsent: boolean
  /** The `read_at` of the newest place of the server that this copy knows. */
  seen: string
  /** The Library epoch of the page: a restored Library takes no place from before. */
  epoch: string
}

export interface ReadingPlaces {
  /** Where to open the file: the newer of this browser's copy and `server`, which came with the file's record. */
  open(assetId: string, server: ReadingPlace | null | undefined): ReadingView | null
  /**
   * `turnedAt` is the time of the page turn, by the clock of this device. It is null when
   * only the zoom or the layout changed: another tab can hold a newer page.
   */
  save(assetId: string, view: ReadingView, turnedAt: number | null): void
}

const isZoom = (value: unknown): value is ReadingView['zoom'] =>
  value === 'fit-width' || value === 'fit-page' || (typeof value === 'number' && Number.isFinite(value) && value > 0)
const isSpread = (value: unknown): value is ReadingView['spread'] => value === 'one' || value === 'two' || value === 'cover'
const isPage = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 1

function readHeld(raw: string | null): Held | null {
  let value: Partial<Record<keyof Held, unknown>> | null
  try {
    value = JSON.parse(raw ?? 'null') as typeof value
  } catch {
    return null
  }
  if (!value || !isPage(value.page)) return null
  return {
    page: value.page,
    ...(isZoom(value.zoom) ? { zoom: value.zoom } : {}),
    ...(isSpread(value.spread) ? { spread: value.spread } : {}),
    ...(typeof value.picture === 'string' ? { picture: value.picture } : {}),
    at: Number(value.at) || 0,
    unsent: value.unsent === true,
    seen: typeof value.seen === 'string' ? value.seen : '',
    epoch: typeof value.epoch === 'string' ? value.epoch : '',
  }
}

export function registerReadingPlaces(target: Window): () => void {
  /** Each account's removal count when this page first knew the account. */
  const started = new Map<string, number | null | undefined>()

  const scope = () => target.prksBrowserScope?.current?.() as { key?: unknown, userId?: unknown } | null | undefined

  function account(): string | null {
    const named = scope()?.key
    const key = typeof named === 'string' ? named : null
    if (key && !started.has(key)) started.set(key, target.prksScopeRemovalGeneration?.(key))
    return key
  }

  /** Another tab can remove the account's data before this page hears that the session ended. */
  const removed = (key: string) => target.prksScopeRemovalGeneration?.(key) !== started.get(key)
  const epoch = () => target.prksBrowserScope?.pageEpoch?.() ?? ''
  const nameOf = (key: string, assetId: string) => `${STORE_PREFIX}${key}:${assetId}`

  function read(assetId: string): Held | null {
    const key = account()
    try {
      const held = key ? readHeld(target.localStorage.getItem(nameOf(key, assetId))) : null
      return held?.epoch === epoch() ? held : null
    } catch {
      return null
    }
  }

  function write(assetId: string, held: Held): void {
    const key = account()
    if (!key || removed(key)) return
    try {
      target.localStorage.setItem(nameOf(key, assetId), JSON.stringify(held))
      if (removed(key)) target.localStorage.removeItem(nameOf(key, assetId))
    } catch { /* Storage is full or denied: the server still gets the page. */ }
  }

  /** The page that still waits for the running request of its file. */
  const next = new Map<string, { key: string | null, held: Held }>()
  const sending = new Map<string, { run: Promise<void>, stop: AbortController }>()
  /** The tab closes: no code runs after an answer any more. */
  let closing = false

  /** One request at a time for each file: of two that overlap, the older page can reach the server last. */
  function send(assetId: string, held: Held): Promise<void> {
    const running = sending.get(assetId)
    if (running && closing) {
      running.stop.abort()
      next.delete(assetId)
      return sendOne(assetId, held, account())
    }
    next.set(assetId, { key: account(), held })
    if (running) return running.run
    const stop = new AbortController()
    const run = (async () => {
      for (let page = next.get(assetId); page; page = next.get(assetId)) {
        next.delete(assetId)
        await sendOne(assetId, page.held, page.key, stop.signal)
      }
    })().finally(() => sending.delete(assetId))
    sending.set(assetId, { run, stop })
    return run
  }

  function onHide(): void {
    closing = true
    for (const [assetId, page] of next) if (page.key === account()) void send(assetId, page.held)
  }
  function onShow(): void {
    closing = false
    sendWaiting()
  }

  async function sendOne(assetId: string, held: Held, key: string | null, signal?: AbortSignal): Promise<void> {
    const userId = scope()?.userId
    if (typeof userId !== 'string' || account() !== key) return
    let answer: ReadingPlace | null = null
    try {
      // No session read comes first: a tab that closes has no time for it. The server refuses the page
      // of another account, so it gets nothing when another tab signed in as somebody else.
      answer = await saveReadingPlace(held.picture ?? assetId, userId, held.page, Math.max(0, Date.now() - held.at), signal)
    } catch (error) {
      noteFinalPrksTransportFailure(error)
      // A file that is gone needs no place. Every other failure is tried again later.
      if (!(error instanceof PrksApiError) || (error.status !== 404 && error.status !== 400)) return
      // Another Library does not know the file either.
      if (await target.prksBrowserScope?.verify?.() !== 'same') return
    }
    if (account() !== key) return
    const now = read(assetId)
    if (!now || now.at !== held.at || now.page !== held.page || now.picture !== held.picture) return
    // The answer can be a newer page of another device: the next opening starts there, also offline.
    write(assetId, { ...now, ...(answer ? { page: answer.page, picture: undefined, seen: answer.read_at } : {}), unsent: false })
  }

  function sendWaiting(): void {
    const key = account()
    if (!key || target.prksGetPdfRememberLastPageEnabled?.() === false) return
    const prefix = nameOf(key, '')
    let waiting: string[]
    try {
      waiting = Object.keys(target.localStorage).filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length))
    } catch {
      return
    }
    void waiting.reduce(async (before, assetId) => {
      await before
      const held = read(assetId)
      if (held?.unsent) await send(assetId, held)
    }, Promise.resolve())
  }

  target.prksReadingPlaces = {
    open(assetId, server) {
      const held = read(assetId)
      const newer = server && (!held || (!held.unsent && server.read_at > held.seen))
      if (!newer) return held
      const taken = { ...held, page: server.page, picture: undefined, at: Date.parse(server.read_at), unsent: false, seen: server.read_at, epoch: epoch() }
      write(assetId, taken)
      return taken
    },
    save(assetId, view, turnedAt) {
      if (!isPage(view.page)) return
      const before = read(assetId)
      if (turnedAt === null) {
        write(assetId, { at: 0, unsent: false, seen: '', epoch: epoch(), ...before, ...view, page: before?.page ?? view.page })
        return
      }
      // Another tab read on while this one waited for more turns.
      if (before?.unsent && before.at > turnedAt) {
        void send(assetId, before)
        return
      }
      const held: Held = { ...view, at: turnedAt, unsent: true, seen: before?.seen ?? '', epoch: epoch() }
      write(assetId, held)
      void send(assetId, held)
    },
  }
  target.prksReadingPlaceStoredNames = (key) => ({ prefixes: [nameOf(key, '')] })

  void target.prksBrowserScope?.resolve?.().then(sendWaiting, () => {})
  // In the capture phase: the reader saves its page in another listener of the same event.
  target.addEventListener('pagehide', onHide, true)
  target.addEventListener('pageshow', onShow)
  const stops = [
    target.prksOfflineRuntimeSubscribe?.((state) => {
      if (state === 'online') sendWaiting()
    }),
    target.prksBrowserScope?.subscribe?.((event) => {
      if (event.type === 'signed-in') sendWaiting()
    }),
  ]
  return () => {
    target.removeEventListener('pagehide', onHide, true)
    target.removeEventListener('pageshow', onShow)
    stops.forEach((stop) => stop?.())
  }
}
