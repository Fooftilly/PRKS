/**
 * The places this account pinned to the sidebar (#2388). The server keeps the
 * list, so it is the same in every browser. This browser keeps a copy, which
 * shows at once and offline, and apart from it each change that the server did
 * not get yet. A change is added once and removed once: tabs that work at the
 * same time cannot lose one of each other.
 * The server answers each change with its list, which takes the place of the copy.
 */
import { shallowRef } from 'vue'
import { accountStorage, newStamp } from '../../api/account-storage'
import { noteFinalPrksTransportFailure, PrksApiError } from '../../api/http'
import { fetchPins, sendPinChanges } from '../../api/pins'
import { newRequestId } from '../../api/request-id'
import type { Pins, PinsUpdated } from '../../api/generated/openapi'
import { t } from '../../i18n'
import { lookOf, type Look } from '../looks/looks'
import { savedViewRecords } from '../saved-views/records'

const STORE_PREFIX = 'prks.pins.v1:'
const STORE_NAME = 'own'
const CHANGES_PREFIX = 'prks.pin-changes.v1:'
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

/** The own color and symbol of a folder or a Research Project; without one, the icon of its kind. */
export interface Pin extends PinPlace, Partial<Look> {
  readonly title: string
}

interface PinChange extends Pin {
  /** Never used again: another tab can send this change too, and then wait with a new one. */
  readonly key: string
  readonly pinned: boolean
  /** The place it goes before, null for the end. Without it, a pinned place stays where it is. */
  readonly before?: PinPlace | null
}

interface Held {
  readonly pins: readonly Pin[]
  /** The change of the server's list that this copy holds. */
  readonly changedAt: string
  /** Another one after each answer and each new name: a request that began before it can hold an older list. */
  readonly stamp: string
}

export interface OwnPins {
  view(): readonly Pin[]
  /** False: the list is full. */
  pin(pin: Pin): boolean
  unpin(pin: Pin): void
  move(pin: Pin, before: PinPlace | null): void
  /** The name or the look that the record has now, also when its page is closed. */
  changed(place: PinPlace & Partial<Pin>): void
  /** One text for each change that only this browser holds. */
  unsent(): string[]
  /** The same changes in words. */
  unsentText(): string[]
  /** Sends what waits, or reads the list of the server. */
  refresh(): Promise<void>
  subscribe(listener: () => void): () => void
  hash(place: PinPlace): string
  icon(place: PinPlace): string
}

const EMPTY: Held = { pins: [], changedAt: '', stamp: '' }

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
  return {
    pins: Array.isArray(value.pins) ? value.pins.filter(isPin) : [],
    changedAt: typeof value.changedAt === 'string' ? value.changedAt : '',
    stamp: typeof value.stamp === 'string' ? value.stamp : '',
  }
}

/** The same rule as `_applied` of the server. */
function applied(pins: readonly Pin[], change: PinChange): readonly Pin[] {
  const { before } = change
  const others = pins.filter((pin) => !samePin(pin, change))
  if (!change.pinned) return others
  if (before === undefined && others.length < pins.length) return pins
  const place = before ? others.findIndex((pin) => samePin(pin, before)) : -1
  const at = place < 0 ? others.length : place
  return [...others.slice(0, at), shown(change), ...others.slice(at)]
}

/** What a row shows. The copy of this browser is text from storage, so its look is checked. */
const shown = (pin: Pin): Pin => ({ type: pin.type, id: pin.id, title: pin.title, ...lookOf(pin) })
const sameShown = (one: Pin, other: Pin): boolean => JSON.stringify(shown(one)) === JSON.stringify(shown(other))

const allApplied = (pins: readonly Pin[], changes: readonly PinChange[]) =>
  changes.reduce((now, change) => applied(now, change), pins)

export function registerPins(target: Window): () => void {
  const storage = accountStorage(target, STORE_PREFIX)
  /** What this page holds when the browser keeps nothing: storage can be full or denied. */
  let unstored: { readonly account: string, readonly held: Held } | null = null
  const account = () => `${storage.key() ?? ''}:${storage.epoch()}`
  const read = () => unstored?.account === account() ? unstored.held : readHeld(storage.read(STORE_NAME))
  const listeners = new Set<() => void>()

  const changeStorage = accountStorage(target, CHANGES_PREFIX)
  let unstoredChanges: { readonly account: string, readonly name: string, readonly change: PinChange }[] = []
  /** Not sent, the oldest first. A move counts from the order that the ones before it made. */
  function readChanges(): { name: string, change: PinChange }[] {
    const stored = changeStorage.names().flatMap((name) => {
      const change = changeStorage.read(name)
      return isChange(change) ? [{ name, change }] : []
    })
    return [...stored, ...unstoredChanges.filter((row) => row.account === account())]
      .sort((one, other) => one.name < other.name ? -1 : 1)
  }
  const changes = () => readChanges().map((row) => row.change)

  function keepChange(name: string, change: PinChange): void {
    unstoredChanges = unstoredChanges.filter((row) => row.name !== name)
    if (!changeStorage.write(name, change)) unstoredChanges.push({ account: account(), name, change })
  }

  function dropChanges(sent: readonly PinChange[]): void {
    const done = new Set(sent.map(({ key }) => key))
    for (const { name, change } of readChanges()) if (done.has(change.key)) changeStorage.remove(name)
    unstoredChanges = unstoredChanges.filter(({ change }) => !done.has(change.key))
    show()
  }

  /** `CREATE_…:id` and `DELETE_…:id` of the records that wait in the queue of this device. */
  let waiting = new Set<string>()
  const waits = (what: 'CREATE' | 'DELETE', { type, id }: PinPlace) => waiting.has(`${what}_${PLACES[type].record}:${id}`)

  /** The record has a change on this device that the server did not get. */
  const edited = ({ id }: PinPlace) => [...waiting].some((op) => op.endsWith(`:${id}`))

  /** False: the queue could not be read, so a record can wait without our knowledge. */
  async function readQueue(): Promise<boolean> {
    type Operation = { operation: string, entity_id?: string, status?: string, held_for?: string }
    const store = target.prksSync?.store
    let queued: Operation[] | undefined
    // The changes of a Reader wait aside. Read on both sides of the queue: they can move between the two.
    let aside: Operation[] = []
    try {
      aside = await store?.listRestored?.() as Operation[] ?? []
      queued = await store?.listOperations?.() as Operation[] | undefined
      aside = aside.concat(await store?.listRestored?.() as Operation[] ?? [])
    } catch { /* below */ }
    if (!queued) return false
    waiting = new Set(queued
      .filter((op) => op.status !== 'acknowledged' && op.status !== 'conflict')
      .concat(aside.filter((op) => op.held_for === 'role' && op.operation.startsWith('CREATE_')))
      .map((op) => `${op.operation}:${op.entity_id}`))
    show()
    return true
  }

  function view(): readonly Pin[] {
    return allApplied(read().pins, changes()).filter((pin) => !waits('DELETE', pin)).map(shown)
  }

  function show(): void {
    const now = view()
    if (JSON.stringify(now) === JSON.stringify(pinned.value)) return
    pinned.value = now
    for (const listener of listeners) listener()
  }

  function write(next: Omit<Held, 'stamp'>): void {
    const held = { ...next, stamp: newStamp() }
    unstored = storage.write(STORE_NAME, held) ? null : { account: account(), held }
    show()
  }

  const userId = () => {
    const value = (target.prksBrowserScope?.current?.() as { userId?: unknown } | null | undefined)?.userId
    return typeof value === 'string' ? value : null
  }

  let again = false

  function take(answer: Pins, sent: readonly PinChange[], stamp: string): void {
    const now = read()
    if (now.stamp !== stamp) {
      // `changed_at` does not tell that a record was deleted or renamed, so only a new answer can.
      again = true
      if (sent.length) write({ ...now, pins: allApplied(now.pins, sent) })
    } else if (answer.changed_at >= now.changedAt) {
      const here = allApplied(now.pins, changes())
      write({
        pins: answer.pins.map((pin) => edited(pin) ? here.find((row) => samePin(row, pin)) ?? pin : pin),
        changedAt: answer.changed_at,
      })
    }
    dropChanges(sent)
  }

  function tellFull({ full }: PinsUpdated, sent: readonly PinChange[]): void {
    if (!full.length) return
    const titles = full.map((place) => sent.filter((change) => samePin(change, place)).at(-1)?.title || t('pins.untitled'))
    void target.prksAlertDialog?.({
      title: t('pins.pin'), message: `${t('pins.full', { max: PINS_MAX })} ${t('pins.notPinned', { titles: titles.join(', ') })}`,
    })
  }

  /** True when the server answered. */
  async function sync(): Promise<boolean> {
    const key = storage.key()
    const user = userId()
    if (!key || !user) return false
    // Read before the queue: a record that is made meanwhile, and its pin, wait for the next round.
    const held = changes()
    const queueRead = await readQueue()
    if (storage.key() !== key || (!queueRead && held.length)) return false
    // The server skips a record that it does not know yet. Such a change stays here with the ones after it, which can count from it.
    const stop = held.findIndex((change) => waits('CREATE', change) || (change.before && waits('CREATE', change.before)))
    const ready = stop < 0 ? held : held.slice(0, stop)
    const sent = ready.slice(0, PINS_MAX)
    if (sent.length < ready.length) again = true
    const { stamp } = read()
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
      take(answer, sent, stamp)
      if ('full' in answer) tellFull(answer as PinsUpdated, sent)
      return true
    } catch (error) {
      noteFinalPrksTransportFailure(error)
      // A change that the server cannot keep would stop every later one.
      if (error instanceof PrksApiError && error.status === 400 && storage.key() === key) {
        dropChanges(sent)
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
    const key = newRequestId()
    // After every change that is here, also when the clock went back.
    const at = Math.max(Date.now(), Number(readChanges().at(-1)?.name.split(':')[0] ?? 0) + 1)
    keepChange(`${String(at).padStart(15, '0')}:${key}`, { ...next, key })
    show()
    void refresh().then(() => {
      if (!unstoredChanges.some((row) => row.change.key === key && row.account === account())) return
      void target.prksAlertDialog?.({ title: t('pins.section'), message: t('pins.notStored') })
    })
  }

  target.prksPins = {
    view,
    pin(pin) {
      if (view().length >= PINS_MAX) return false
      // At the end, also when an older change placed it elsewhere.
      change({ ...shown(pin), pinned: true, before: null })
      return true
    },
    unpin(pin) {
      change({ ...shown(pin), pinned: false })
    },
    move(pin, before) {
      change({ ...shown(pin), pinned: true, before })
    },
    changed(place) {
      const held = read()
      const old = view().find((row) => samePin(row, place))
      const pin = old && shown({ ...old, ...place })
      if (old && pin && !sameShown(old, pin)) {
        for (const { name, change: waits } of readChanges()) {
          if (samePin(waits, pin)) keepChange(name, { ...waits, ...pin })
        }
        write({ ...held, pins: held.pins.map((row) => samePin(row, pin) ? pin : row) })
      }
    },
    unsent: () => changes().map((waits) => JSON.stringify(waits)),
    unsentText: () => changes().map(({ pinned: stays, title }) => `${t(stays ? 'pins.pin' : 'pins.unpin')}: ${title || t('pins.untitled')}`),
    refresh,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    hash: pinHash,
    icon: pinIcon,
  }
  target.prksPinsStoredNames = storage.storedNames
  target.prksPinChangesStoredNames = changeStorage.storedNames

  const start = () => { show(); void refresh() }
  const onStorage = (event: StorageEvent) => { if ([STORE_PREFIX, CHANGES_PREFIX].some((prefix) => event.key?.startsWith(prefix))) show() }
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
      // It was made, renamed or deleted.
      if (acknowledged && [...read().pins, ...changes()].some((row) => row.id === op?.entity_id)) void refresh()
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
    delete target.prksPinChangesStoredNames
  }
}
