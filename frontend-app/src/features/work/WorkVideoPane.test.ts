import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WorkVideoPane from './WorkVideoPane.vue'

let state = 'online'
let tell: (state: string) => void = () => {}

beforeEach(() => {
  state = 'online'
  vi.stubGlobal('prksOfflineRuntimeState', () => state)
  vi.stubGlobal('prksOfflineRuntimeSubscribe', (fn: (state: string) => void) => {
    tell = (next) => { state = next; fn(next) }
    return () => {}
  })
})
afterEach(() => { vi.unstubAllGlobals() })

const show = () => mount(WorkVideoPane, { props: { source: { provider: 'youtube', providerId: 'abcdefghijk', sourceUrl: '' } } })

describe('WorkVideoPane without a connection', () => {
  it('says that notes still work, and shows the player when the connection returns', async () => {
    state = 'offline'
    const pane = show()
    expect(pane.find('iframe').exists()).toBe(false)
    expect(pane.get('[role="status"]').text()).toContain('Your notes still work')
    tell('online')
    await nextTick()
    expect(pane.find('iframe').exists()).toBe(true)
  })

  it('loads the player on request, as only the PRKS server can be away', async () => {
    state = 'offline'
    const pane = show()
    await pane.findAll('button').find((button) => button.text() === 'Try again')!.trigger('click')
    expect(pane.find('iframe').exists()).toBe(true)
  })

  it('keeps a player that is there', async () => {
    const pane = show()
    const player = pane.get('iframe').element
    tell('offline')
    await nextTick()
    expect(pane.get('iframe').element).toBe(player)
  })
})
