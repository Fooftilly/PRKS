/**
 * The places this account pinned to the sidebar (#2388). The server keeps the
 * list, so it is the same in every browser. This browser keeps a copy, which
 * shows at once and offline, with the changes that the server did not get yet.
 * The server answers each change with its list, which takes the place of the copy.
 */
import { shallowRef } from 'vue'
import { accountStorage } from '../../api/account-storage'
import { noteFinalPrksTransportFailure, PrksApiError } from '../../api/http'
import { fetchPins, sendPinChanges } from '../../api/pins'
import { newRequestId } from '../../api/request-id'
import type { Pins, PinsUpdated } from '../../api/generated/openapi'
import { t } from '../../i18n'
import { savedViewRecords } from '../saved-views/records'

const STORE_PREFIX = 'prks.pins.v1:'
const STORE_NAME = 'own'
/** What the server keeps too. */
export const PINS_MAX = 100

const PLACES = {
  folder: { path: '#/folders/', icon: 'folder', record: 'FOLDER' },
  project: { path: '#/projects/', icon: 'telescope', record: 'PROJECT' },
  saved_view: { path: '#/views/', icon: 'bookmark', record: 'SAVED_VIEW' },
  person: { path: '#/people/', icon: 'user', record: 'PERSON' },
  playlist: { path: '#/playlists/', icon: 'clapperboard', record: 'PLAYLIST' },
  work: { path: '#/works/', icon: 'file-text', record: 'WORK' },
} as const

export type PinType = keyof typeof PLACES

export interface PinPlace {
  readonly type: PinType
  readonly id: string
}

export interface Pin extends PinPlace {
  readonly title: string
}

interface PinChange extends Pin {
  /** Never used again: another tab can send this change too, and then wait with a new one. */
  readonly key: string
  readonly pinned: boolean
  /** The place it goes before, null for the end. Without it, a pinned place stays where it is. */
  readonly before?: PinPlace | null
  /** A request took it along, so the server can have it, now or later. */
  readonly tried?: true
}

interface Held {
  readonly pins: readonly Pin[]
  /** Not sent, the oldest first. A move counts from the order that the ones before it made. */
  readonly changes: readonly PinChange[]
  /** The change of the server's list that this copy holds. */
  readonly changedAt: string
}

export interface OwnPins {
  view(): readonly Pin[]
  /** False: the list is full. */
  pin(pin: Pin): boolean
  unpin(place: PinPlace): void
  move(pin: Pin, before: PinPlace | null): void
  /** A page shows the name that the record has now. */
  named(pin: Pin): void
  /** Sends what waits, or reads the list of the server. */
  refresh(): Promise<void>
  subscribe(listener: () => void): () => void
  hash(place: PinPlace): string
  icon(place: PinPlace): string
}

const EMPTY: Held = { pins: [], changes: [], changedAt: '' }

/** What the sidebar and the pin buttons show. */
export const pinned = shallowRef<readonly Pin[]>([])

export const pinKey = ({ type, id }: PinPlace): string => `${type}:${id}`
export const samePin = (one: PinPlace, other: PinPlace): boolean => pinKey(one) === pinKey(other)
export const pinHash = ({ type, id }: PinPlace): string => PLACES[type].path + encodeURIComponent(id)
export const pinIcon = ({ type }: PinPlace): string => PLACES[type].icon

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
const isPlace = (value: unknown): value is PinPlace =>
  isObject(value) && typeof value.type === 'string' && value.type in PLACES && typeof value.id === 'string'
const isPin = (value: unknown): value is Pin => isPlace(value) && typeof (value as Partial<Pin>).title === 'string'
const isChange = (value: unknown): value is PinChange =>
  isPin(value) && typeof (value as Partial<PinChange>).pinned === 'boolean' && typeof (value as Partial<PinChange>).key === 'string'
  && ((value as PinChange).before == null || isPlace((value as PinChange).before))

function readHeld(value: unknown): Held {
  if (!isObject(value)) return EMPTY
  const list = <T>(rows: unknown, fits: (row: unknown) => row is T) => Array.isArray(rows) ? rows.filter(fits) : []
  return {
    pins: list(value.pins, isPin),
    changes: list(value.changes, isChange),
    changedAt: typeof value.changedAt === 'string' ? value.changedAt : '',
  }
}

/** The same rule as `_applied` of the server. */
function applied(pins: readonly Pin[], change: PinChange): readonly Pin[] {
  const { type, id, title, before } = change
  const others = pins.filter((pin) => !samePin(pin, change))
  if (!change.pinned) return others
  if (before === undefined && others.length < pins.length) return pins
  const place = before ? others.findIndex((pin) => samePin(pin, before)) : -1
  const at = place < 0 ? others.length : place
  return [...others.slice(0, at), { type, id, title }, ...others.slice(at)]
}

export function registerPins(target: Window): () => void {
  const storage = accountStorage(target, STORE_PREFIX)
  /** What this page holds when the browser keeps nothing: storage can be full or denied. */
  let unstored: { readonly account: string, readonly held: Held } | null = null
  const account = () => `${storage.key() ?? ''}:${storage.epoch()}`
  const read = () => unstored?.account === account() ? unstored.held : readHeld(storage.read(STORE_NAME))
  const listeners = new Set<() => void>()

  /** `CREATE_…:id` and `DELETE_…:id` of the records that wait in the queue of this device. */
  let waiting = new Set<string>()
  const waits = (what: 'CREATE' | 'DELETE', { type, id }: PinPlace) => waiting.has(`${what}_${PLACES[type].record}:${id}`)

  /** False: the queue could not be read, so a record can wait without our knowledge. */
  async function readQueue(): Promise<boolean> {
    const operations = await target.prksReadDurableOperations?.() as
      { operation: string, entity_id?: string, status?: string }[] | null | undefined
    if (!operations) return false
    waiting = new Set(operations
      .filter((op) => op.status !== 'acknowledged' && op.status !== 'conflict')
      .map((op) => `${op.operation}:${op.entity_id}`))
    show()
    return true
  }

  function view(): readonly Pin[] {
    const { pins, changes } = read()
    return changes.reduce(applied, pins).filter((pin) => !waits('DELETE', pin))
  }

  function show(): void {
    const now = view()
    if (JSON.stringify(now) === JSON.stringify(pinned.value)) return
    pinned.value = now
    for (const listener of listeners) listener()
  }

  function write(held: Held): void {
    unstored = storage.write(STORE_NAME, held) ? null : { account: account(), held }
    show()
  }

  const userId = () => {
    const value = (target.prksBrowserScope?.current?.() as { userId?: unknown } | null | undefined)?.userId
    return typeof value === 'string' ? value : null
  }

  /** A change can come while a request runs: `sent` names the ones that the server has. */
  const unsent = (sent: readonly PinChange[]) => {
    const done = new Set(sent.map(({ key }) => key))
    return read().changes.filter(({ key }) => !done.has(key))
  }

  function take(answer: Pins, sent: readonly PinChange[]): void {
    const now = read()
    // Another tab can hold a later list than the answer to this one.
    const later = answer.changed_at < now.changedAt
    write({
      pins: later ? now.pins : answer.pins, changedAt: later ? now.changedAt : answer.changed_at, changes: unsent(sent),
    })
  }

  function tellFull({ full }: PinsUpdated, sent: readonly PinChange[]): void {
    if (!full.length) return
    const titles = full.map((place) => sent.filter((change) => samePin(change, place)).at(-1)?.title || t('pins.untitled'))
    void target.prksAlertDialog?.({
      title: t('pins.pin'), message: `${t('pins.full', { max: PINS_MAX })} ${t('pins.notPinned', { titles: titles.join(', ') })}`,
    })
  }

  let again = false
  /** True when the server answered. */
  async function sync(): Promise<boolean> {
    const key = storage.key()
    const user = userId()
    if (!key || !user) return false
    const queueRead = await readQueue()
    if (storage.key() !== key || (!queueRead && read().changes.length)) return false
    // The server skips a record that it does not know yet. Such a change stays here with the ones after it, which can count from it.
    const held = read().changes
    const stop = held.findIndex((change) => waits('CREATE', change) || (change.before && waits('CREATE', change.before)))
    const ready = stop < 0 ? held : held.slice(0, stop)
    const sent = ready.slice(0, PINS_MAX)
    if (sent.length < ready.length) again = true
    const names = new Set(sent.map(({ key: name }) => name))
    if (sent.some(({ tried }) => !tried)) {
      write({ ...read(), changes: held.map((change) => names.has(change.key) ? { ...change, tried: true } : change) })
    }
    try {
      const answer = sent.length
        ? await sendPinChanges({
            user_id: user,
            changes: sent.map(({ key: name, type, id, pinned: stays, before }) =>
              ({ key: name, type, id, pinned: stays, ...(before === undefined ? {} : { before: before && { type: before.type, id: before.id } }) })),
          })
        : await fetchPins()
      // Another tab can sign in as somebody else while this one still shows the first account.
      if (storage.key() !== key || answer.user_id !== user) return false
      take(answer, sent)
      if ('full' in answer) tellFull(answer as PinsUpdated, sent)
      return true
    } catch (error) {
      noteFinalPrksTransportFailure(error)
      // A change that the server cannot keep would stop every later one.
      if (error instanceof PrksApiError && error.status === 400 && storage.key() === key) {
        write({ ...read(), changes: unsent(sent) })
        return true
      }
      return false
    }
  }

  let running: Promise<void> | null = null
  /** One request at a time: the answer of an older one would bring back an older list. */
  function refresh(): Promise<void> {
    again = true
    running ??= (async () => {
      while (again) {
        again = false
        if (!await sync()) break
      }
    })().finally(() => { running = null })
    return running
  }

  function change(next: Omit<PinChange, 'key'>): void {
    if (!storage.key()) return
    const held = read()
    const last = held.changes.at(-1)
    // Another tab can still be sending the last one: the server must see it before this one.
    const before = last && !last.tried && samePin(last, next) ? held.changes.slice(0, -1) : held.changes
    write({ ...held, changes: [...before, { ...next, key: newRequestId() }] })
    void refresh()
  }

  target.prksPins = {
    view,
    pin({ type, id, title }) {
      if (view().length >= PINS_MAX) return false
      // At the end, also when an older change placed it elsewhere.
      change({ type, id, title, pinned: true, before: null })
      return true
    },
    unpin({ type, id }) {
      change({ type, id, title: '', pinned: false })
    },
    move({ type, id, title }, before) {
      change({ type, id, title, pinned: true, before })
    },
    named(pin) {
      const held = read()
      const renamed = <T extends Pin>(rows: readonly T[]) =>
        rows.map((row) => samePin(row, pin) ? { ...row, title: pin.title } : row)
      const old = view().find((row) => samePin(row, pin))
      if (old && old.title !== pin.title) {
        write({ ...held, pins: renamed(held.pins), changes: renamed(held.changes) })
      }
    },
    refresh,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    hash: pinHash,
    icon: pinIcon,
  }
  target.prksPinsStoredNames = storage.storedNames

  const start = () => { show(); void refresh() }
  const onStorage = (event: StorageEvent) => { if (event.key?.startsWith(STORE_PREFIX)) show() }
  const onVisible = () => { if (target.document.visibilityState === 'visible') void refresh() }
  void target.prksBrowserScope?.resolve?.().then(start, () => {})
  target.addEventListener('storage', onStorage)
  target.document.addEventListener('visibilitychange', onVisible)
  const stops = [
    target.prksOfflineRuntimeSubscribe?.((state) => { if (state === 'online') void refresh() }),
    target.prksBrowserScope?.subscribe?.((event) => { if (event.type === 'signed-in') start(); else show() }),
    savedViewRecords().onWrite(() => { if (read().pins.some(({ type }) => type === 'saved_view')) void refresh() }),
    target.prksSync?.subscribe?.((event) => {
      // Another tab can own the runner: it relays what the server answered.
      const { relayed } = (event ?? {}) as { relayed?: unknown }
      const { acknowledged, op } = (relayed ?? event ?? {}) as { acknowledged?: unknown, op?: { entity_id?: unknown } }
      const { pins, changes } = read()
      // It was made, renamed or deleted.
      if (acknowledged && [...pins, ...changes].some((row) => row.id === op?.entity_id)) void refresh()
      else void readQueue()
    }),
    () => target.removeEventListener('storage', onStorage),
    () => target.document.removeEventListener('visibilitychange', onVisible),
  ]
  return () => {
    stops.forEach((stop) => stop?.())
    pinned.value = []
    delete target.prksPins
    delete target.prksPinsStoredNames
  }
}
