import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PinsUpdateRequest } from '../../api/generated/openapi'
import PinButton from './PinButton.vue'
import PinnedPlaces from './PinnedPlaces.vue'
import { savedViewRecords } from '../saved-views/records'
import { pinned, PINS_MAX, registerPins, type Pin, type PinType } from './pins'

const at = (n: number) => `2026-05-01T10:00:0${n}.000000Z`
const place = (type: PinType, id: string, title = `Title ${id}`): Pin =>
  ({ type, id, title, color: '', symbol: '' })

let account: { key: string, userId: string } | null
let server: { user_id: string, pins: Pin[], changed_at: string }
let answer: () => Response | Promise<Response>
let sent: (PinsUpdateRequest | null)[]
let goOnline: (state: string) => void
let tellSync: (event: unknown) => void
let queue: { operation: string, entity_id: string, status: string }[] | null
let stop: () => void

const settled = () => new Promise((resolve) => setTimeout(resolve))
const own = () => window.prksPins!
const ids = () => pinned.value.map((pin) => pin.id)

async function start(): Promise<void> {
  stop = registerPins(window)
  await settled()
}

beforeEach(async () => {
  localStorage.clear()
  account = { key: 'a', userId: 'U-a' }
  server = { user_id: 'U-a', pins: [place('folder', 'F-1'), place('work', 'W-1')], changed_at: at(1) }
  sent = []
  queue = []
  answer = () => Response.json(server)
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    sent.push(init?.body ? JSON.parse(String(init.body)) as PinsUpdateRequest : null)
    return answer()
  }))
  window.prksBrowserScope = { current: () => account, resolve: async () => account, pageEpoch: () => '1',
    verify: async () => 'same', subscribe: () => () => {} }
  window.prksScopeRemovalGeneration = () => 0
  window.prksOfflineRuntimeSubscribe = (listener) => { goOnline = listener; return () => {} }
  window.prksSync = { subscribe: (listener: (event: unknown) => void) => { tellSync = listener; return () => {} },
    store: { listOperations: async () => { if (!queue) throw new Error('no storage'); return queue } } } as never
  await start()
})
afterEach(() => {
  stop()
  for (const name of ['prksBrowserScope', 'prksScopeRemovalGeneration', 'prksOfflineRuntimeSubscribe', 'prksSync'] as const) {
    delete window[name]
  }
  vi.unstubAllGlobals()
})

const offline = () => { answer = () => Promise.reject(new TypeError('Failed to fetch')) }

describe('the pinned places of an account', () => {
  it('shows the list of the server, and a change at once', async () => {
    expect(ids()).toEqual(['F-1', 'W-1'])
    own().pin(place('person', 'P-1'))
    expect(ids()).toEqual(['F-1', 'W-1', 'P-1'])
    server = { ...server, pins: [...server.pins, place('person', 'P-1', 'New name')], changed_at: at(2) }
    await settled()
    expect(sent.at(-1)).toEqual({ user_id: 'U-a', changes: [{ key: expect.any(String), type: 'person', id: 'P-1', pinned: true, before: null }] })
    expect(pinned.value.at(-1)!.title).toBe('New name')
    goOnline('online')
    await settled()
    expect(sent.at(-1)).toBeNull()
  })

  it('shows the list of the server on a page that is not secure', async () => {
    stop()
    localStorage.clear()
    const real = globalThis.crypto
    vi.stubGlobal('crypto', { getRandomValues: real.getRandomValues.bind(real) })
    await start()
    expect(ids()).toEqual(['F-1', 'W-1'])
  })

  it('keeps the pin of a record that was made while the queue was read', async () => {
    let read: (rows: typeof queue) => void = () => {}
    window.prksSync!.store!.listOperations = () => new Promise((done) => { read = done })
    goOnline('online')
    const before = sent.length
    own().pin(place('folder', 'F-new'))
    window.prksSync!.store!.listOperations = async () => [{ operation: 'CREATE_FOLDER', entity_id: 'F-new', status: 'pending' }]
    read([])
    await settled()
    expect(sent.slice(before).flatMap((request) => request?.changes ?? [])).toEqual([])
    expect(ids()).toContain('F-new')
    expect(own().unsent()).toHaveLength(1)
    own().unpin(place('work', 'W-1'))
    expect(own().unsentText()).toEqual([expect.stringMatching(/^Pin to the sidebar: /), 'Unpin from the sidebar: Title W-1'])
  })

  it('keeps changes offline and sends them later', async () => {
    offline()
    own().pin(place('project', 'R-1'))
    own().move(place('project', 'R-1'), { type: 'folder', id: 'F-1' })
    own().unpin(place('work', 'W-1'))
    await settled()
    expect(ids()).toEqual(['R-1', 'F-1'])
    stop()
    await start()
    expect(ids()).toEqual(['R-1', 'F-1'])
    answer = () => Response.json(server)
    goOnline('online')
    await settled()
    expect(sent.at(-1)!.changes).toEqual([
      { key: expect.any(String), type: 'project', id: 'R-1', pinned: true, before: null },
      { key: expect.any(String), type: 'project', id: 'R-1', pinned: true, before: { type: 'folder', id: 'F-1' } },
      { key: expect.any(String), type: 'work', id: 'W-1', pinned: false },
    ])
  })

  it('keeps a move that a later move counts from', async () => {
    server = { ...server, pins: ['A', 'B', 'C'].map((id) => place('folder', id)), changed_at: at(2) }
    goOnline('online')
    await settled()
    offline()
    own().move(place('folder', 'A'), null)
    own().move(place('folder', 'B'), { type: 'folder', id: 'A' })
    own().move(place('folder', 'A'), { type: 'folder', id: 'C' })
    expect(ids()).toEqual(['A', 'C', 'B'])
    await settled()
    answer = () => Response.json(server)
    goOnline('online')
    await settled()
    expect(sent.at(-1)!.changes).toHaveLength(3)
  })

  it('sends more changes than one request takes in their order', async () => {
    offline()
    own().unpin(place('work', 'W-1'))
    for (let n = 1; n < PINS_MAX; n += 1) own().pin(place('folder', `F-n${n}`))
    own().unpin(place('folder', 'F-1'))
    own().pin(place('folder', 'F-last'))
    await settled()
    sent = []
    answer = () => Response.json(server)
    goOnline('online')
    await vi.waitFor(() => expect(sent.at(-1)?.changes.at(-1)?.id).toBe('F-last'))
    expect(sent.map((body) => body?.changes.length)).toEqual([PINS_MAX, 2])
  })

  it('reads the list again after a Saved View was changed', async () => {
    server = { ...server, pins: [place('saved_view', 'V-1')], changed_at: at(2) }
    goOnline('online')
    await settled()
    server = { ...server, pins: [], changed_at: at(3) }
    await savedViewRecords().remove('V-1').catch(() => {})
    await vi.waitFor(() => expect(ids()).toEqual([]))
  })

  it('holds the pin of a record that the server does not know yet, and hides one that is deleted here', async () => {
    queue = [{ operation: 'CREATE_FOLDER', entity_id: 'F-9', status: 'queued' }, { operation: 'DELETE_WORK', entity_id: 'W-1', status: 'queued' }]
    own().pin(place('folder', 'F-9'))
    await settled()
    expect(sent.at(-1)).toBeNull()
    expect(ids()).toEqual(['F-1', 'F-9'])
    queue = []
    tellSync({ acknowledged: true, operation: 'CREATE_FOLDER', op: { entity_id: 'F-9' } })
    await settled()
    expect(sent.at(-1)!.changes).toEqual([{ key: expect.any(String), type: 'folder', id: 'F-9', pinned: true, before: null }])
  })

  it('holds the pin of a record that waits until the user can edit again', async () => {
    let held = [{ operation: 'CREATE_FOLDER', entity_id: 'F-9', held_for: 'role' }]
    window.prksSync!.store!.listRestored = async () => held
    own().pin(place('folder', 'F-9'))
    await settled()
    expect(sent.at(-1)).toBeNull()
    expect(ids()).toContain('F-9')
    held = []
    goOnline('online')
    await settled()
    expect(sent.at(-1)!.changes).toHaveLength(1)
  })

  it('sends nothing while the queue cannot be read', async () => {
    queue = null
    own().pin(place('folder', 'F-9'))
    await settled()
    expect(sent.at(-1)).toBeNull()
    expect(ids()).toContain('F-9')
    queue = []
    goOnline('online')
    await settled()
    expect(sent.at(-1)!.changes).toHaveLength(1)
  })

  it('names the places that did not fit', async () => {
    const alert = vi.fn(async () => undefined)
    vi.stubGlobal('prksAlertDialog', alert)
    answer = () => Response.json({ ...server, full: [{ type: 'folder', id: 'F-9' }] })
    own().pin(place('folder', 'F-9'))
    await settled()
    expect(alert).toHaveBeenCalledWith(expect.objectContaining({
      message: 'The sidebar holds at most 100 pinned places. Not pinned: Title F-9.' }))
    expect(ids()).toEqual(['F-1', 'W-1'])
  })

  it('holds the moves that count from a record that the server does not know yet', async () => {
    queue = [{ operation: 'CREATE_FOLDER', entity_id: 'F-9', status: 'queued' }]
    own().pin(place('folder', 'F-9'))
    own().move(place('folder', 'F-9'), { type: 'folder', id: 'F-1' })
    own().move(place('work', 'W-1'), { type: 'folder', id: 'F-9' })
    await settled()
    expect(ids()).toEqual(['W-1', 'F-9', 'F-1'])
    expect(sent.at(-1)).toBeNull()
    queue = []
    // The answer came to the runner of another tab.
    tellSync({ relayed: { acknowledged: true, operation: 'CREATE_FOLDER', op: { entity_id: 'F-9' } } })
    await settled()
    expect(sent.at(-1)!.changes.map(({ id }) => id)).toEqual(['F-9', 'F-9', 'W-1'])
  })

  it('keeps a change that another tab made after it sent the one that this tab waits for', async () => {
    let release: (answer: Response) => void = () => {}
    answer = () => new Promise<Response>((resolve) => { release = resolve })
    own().pin(place('folder', 'F-2'))
    await settled()
    const name = Object.keys(localStorage).find((key) => key.startsWith('prks.pin-changes.v1:'))!
    const held = JSON.parse(localStorage.getItem(name)!) as object
    localStorage.setItem(`${name}-other`, JSON.stringify({ ...held, id: 'F-3', key: 'other' }))
    offline()
    release(Response.json(server))
    await settled()
    expect(own().view().map(({ id }) => id)).toContain('F-3')
  })

  it('sends a change again that another tab can still be sending, before the one that takes it back', async () => {
    answer = () => new Promise(() => {})
    own().pin(place('person', 'P-1'))
    await settled()
    const first = sent.at(-1)!.changes[0]
    stop()
    // The other tab: the first request is on its way, and nobody knows its answer.
    answer = () => Response.json(server)
    stop = registerPins(window)
    own().unpin(place('person', 'P-1'))
    await settled()
    expect(sent.filter((request) => request).at(-1)!.changes).toEqual([first, { key: expect.any(String), type: 'person', id: 'P-1', pinned: false }])
  })

  it('keeps a change that another tab makes while this one stores an answer', async () => {
    own().pin(place('folder', 'F-2'))
    const name = Object.keys(localStorage).find((key) => key.startsWith('prks.pin-changes.v1:'))!
    const held = JSON.parse(localStorage.getItem(name)!) as object
    const setItem = Storage.prototype.setItem
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key.startsWith('prks.pins.v1:')) setItem.call(this, `${name}-other`, JSON.stringify({ ...held, id: 'F-3', key: 'other' }))
      setItem.call(this, key, value)
    })
    offline()
    answer = () => { offline(); return Response.json(server) }
    await settled()
    write.mockRestore()
    expect(ids()).toEqual(['F-1', 'W-1', 'F-3'])
  })

  it('drops a change that the server refuses, and keeps one that it did not get', async () => {
    answer = () => Response.json({ error: 'no' }, { status: 400 })
    own().pin(place('folder', 'F-2'))
    await settled()
    expect(ids()).toEqual(['F-1', 'W-1'])
    answer = () => Response.json({ error: 'busy' }, { status: 503 })
    own().pin(place('folder', 'F-2'))
    await settled()
    expect(ids()).toEqual(['F-1', 'W-1', 'F-2'])
  })

  it('takes no answer from before another tab read the list, and reads it again', async () => {
    let reply!: () => void
    const old = structuredClone(server)
    answer = () => new Promise((resolve) => { reply = () => resolve(Response.json(old)) })
    goOnline('online')
    await settled()
    // The folder was deleted and the file renamed: the pin list itself did not change.
    server = { ...server, pins: [place('work', 'W-1', 'New name')] }
    const name = Object.keys(localStorage).find((key) => key.startsWith('prks.pins.v1:'))!
    localStorage.setItem(name, JSON.stringify({ ...JSON.parse(localStorage.getItem(name)!), pins: server.pins, stamp: 'other' }))
    offline()
    reply()
    await settled()
    expect(pinned.value).toEqual(server.pins)
    answer = () => Response.json(server)
    goOnline('online')
    await settled()
    expect(pinned.value).toEqual(server.pins)
  })

  it('takes no older list, and no list of another account', async () => {
    server = { ...server, pins: [], changed_at: at(0) }
    goOnline('online')
    await settled()
    expect(ids()).toEqual(['F-1', 'W-1'])
    server = { user_id: 'U-b', pins: [], changed_at: at(9) }
    goOnline('online')
    await settled()
    expect(ids()).toEqual(['F-1', 'W-1'])
  })

  it('shows nothing of the account before after somebody else signed in', async () => {
    account = { key: 'b', userId: 'U-b' }
    server = { user_id: 'U-b', pins: [], changed_at: '' }
    goOnline('online')
    await settled()
    expect(ids()).toEqual([])
  })
})

describe('the pin beside a title', () => {
  const button = (props: Pin) => mount(PinButton, { props })

  it('pins, unpins, and brings a new name to the sidebar', async () => {
    const wrapper = button(place('folder', 'F-7', 'Ports'))
    expect(wrapper.get('button').attributes('aria-pressed')).toBe('false')
    await wrapper.get('button').trigger('click')
    expect(wrapper.get('button').attributes('aria-pressed')).toBe('true')
    await wrapper.setProps({ title: 'Harbours' })
    expect(pinned.value.at(-1)!.title).toBe('Harbours')
    await wrapper.get('button').trigger('click')
    expect(ids()).not.toContain('F-7')
  })

  it('brings a new color and symbol to the sidebar, also before the server knows them', async () => {
    vi.stubGlobal('prksIcon', (name: string) => `<i class="lucide-${name}"></i>`)
    server = { ...server, pins: [{ ...place('project', 'RP-1', 'Ports'), color: 'green', symbol: 'globe' }], changed_at: at(2) }
    goOnline('online')
    await settled()
    const sidebar = mount(PinnedPlaces, { props: { currentHref: null } })
    const icon = () => sidebar.get('.nav-link__icon')
    expect([icon().attributes('data-prks-color'), icon().find('.lucide-globe').exists()]).toEqual(['green', true])
    offline()
    const wrapper = mount(PinButton, { props: { type: 'project', id: 'RP-1', title: 'Ports', record: { color: 'crimson', symbol: 'map' } } })
    await settled()
    expect([icon().attributes('data-prks-color'), icon().find('.lucide-map').exists()]).toEqual(['crimson', true])
    await wrapper.setProps({ record: { color: '', symbol: '' } })
    await settled()
    expect([icon().attributes('data-prks-color'), icon().find('.lucide-telescope').exists()]).toEqual([undefined, true])
  })

  it('keeps a new look over the answer of a server that did not get it yet', async () => {
    queue = [{ operation: 'SET_FOLDER_FIELD', entity_id: 'F-1', status: 'pending' }]
    const wrapper = mount(PinButton, { props: { type: 'folder', id: 'F-1', title: 'Ports', record: { color: 'green', symbol: '' } } })
    goOnline('online')
    await settled()
    expect(pinned.value[0]).toEqual({ ...place('folder', 'F-1', 'Ports'), color: 'green' })
    queue = []
    server = { ...server, pins: [{ ...place('folder', 'F-1', 'Ports'), color: 'blue' }, place('work', 'W-1')] }
    tellSync({ acknowledged: true, op: { entity_id: 'F-1' } })
    await settled()
    expect(pinned.value[0]!.color).toBe('blue')
    wrapper.unmount()
  })

  it('keeps the new look of a record that is pinned before the server has it', async () => {
    queue = [{ operation: 'SET_FOLDER_FIELD', entity_id: 'F-8', status: 'pending' }]
    server = { ...server, pins: [...server.pins, place('folder', 'F-8', 'Ports')], changed_at: at(2) }
    own().pin({ ...place('folder', 'F-8', 'Ports'), color: 'green' })
    await settled()
    expect(own().unsent()).toEqual([])
    expect(pinned.value.at(-1)).toEqual({ ...place('folder', 'F-8', 'Ports'), color: 'green' })
  })

  it('draws no color or symbol that PRKS does not have', async () => {
    const name = Object.keys(localStorage).find((key) => key.startsWith('prks.pins.v1:'))!
    const held = JSON.parse(localStorage.getItem(name)!)
    localStorage.setItem(name, JSON.stringify({ ...held, pins: [{ ...place('folder', 'F-1'), color: 'url(x)', symbol: 'nothing' }] }))
    offline()
    stop()
    await start()
    expect(pinned.value).toEqual([place('folder', 'F-1')])
  })

  it('says that a change is only in this tab when neither the server nor the browser took it', async () => {
    const alert = vi.fn(async (_options: { message?: string }) => {})
    vi.stubGlobal('prksAlertDialog', alert)
    offline()
    own().pin(place('folder', 'F-7'))
    await settled()
    expect(alert).not.toHaveBeenCalled()
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError') })
    own().pin(place('folder', 'F-8'))
    await settled()
    expect(alert).toHaveBeenCalledOnce()
    expect(alert.mock.calls[0]![0].message).toContain('only in this tab')
    answer = () => Response.json(server)
    own().pin(place('folder', 'F-9'))
    await settled()
    expect(alert).toHaveBeenCalledOnce()
    full.mockRestore()
  })

  it('says that the list is full', async () => {
    server = { ...server, pins: Array.from({ length: PINS_MAX }, (_, n) => place('work', `W-${n}`)), changed_at: at(3) }
    goOnline('online')
    await settled()
    const alert = vi.fn()
    vi.stubGlobal('prksAlertDialog', alert)
    await button(place('folder', 'F-7')).get('button').trigger('click')
    expect(alert).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('100') as string }))
    expect(ids()).not.toContain('F-7')
  })
})
