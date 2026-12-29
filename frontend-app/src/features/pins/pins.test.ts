import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PinsUpdateRequest } from '../../api/generated/openapi'
import PinButton from './PinButton.vue'
import { pinned, PINS_MAX, registerPins, type Pin, type PinType } from './pins'

const at = (n: number) => `2026-05-01T10:00:0${n}.000000Z`
const place = (type: PinType, id: string, title = `Title ${id}`): Pin => ({ type, id, title })

let account: { key: string, userId: string } | null
let server: { user_id: string, pins: Pin[], changed_at: string }
let answer: () => Response | Promise<Response>
let sent: (PinsUpdateRequest | null)[]
let goOnline: (state: string) => void
let tellSync: (event: unknown) => void
let queue: { operation: string, entity_id: string, status: string }[]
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
  window.prksSync = { subscribe: (listener: (event: unknown) => void) => { tellSync = listener; return () => {} } } as never
  window.prksDurableOperationsOrNone = async () => queue
  await start()
})
afterEach(() => {
  stop()
  for (const name of ['prksBrowserScope', 'prksScopeRemovalGeneration', 'prksOfflineRuntimeSubscribe', 'prksSync', 'prksDurableOperationsOrNone'] as const) {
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
    expect(sent.at(-1)).toEqual({ user_id: 'U-a', changes: [{ type: 'person', id: 'P-1', pinned: true, before: null }] })
    expect(pinned.value.at(-1)!.title).toBe('New name')
    goOnline('online')
    await settled()
    expect(sent.at(-1)).toBeNull()
  })

  it('keeps changes offline, one for each place, and sends them later', async () => {
    offline()
    own().pin(place('project', 'R-1'))
    own().move(place('project', 'R-1'), { type: 'folder', id: 'F-1' })
    own().unpin({ type: 'work', id: 'W-1' })
    await settled()
    expect(ids()).toEqual(['R-1', 'F-1'])
    stop()
    await start()
    expect(ids()).toEqual(['R-1', 'F-1'])
    answer = () => Response.json(server)
    goOnline('online')
    await settled()
    expect(sent.at(-1)!.changes).toEqual([
      { type: 'project', id: 'R-1', pinned: true, before: { type: 'folder', id: 'F-1' } },
      { type: 'work', id: 'W-1', pinned: false },
    ])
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
    expect(sent.at(-1)!.changes).toEqual([{ type: 'folder', id: 'F-9', pinned: true, before: null }])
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
