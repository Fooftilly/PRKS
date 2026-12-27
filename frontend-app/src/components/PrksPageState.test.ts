import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { animationsReduced, chooseAnimations, chooseStopButton } from '../motion'
import { axeViolations } from '../axe-test'
import PrksPageState from './PrksPageState.vue'

let answer: (state: string) => void = () => {}
beforeEach(() => {
  vi.stubGlobal('prksOfflineRuntimeState', () => 'offline')
  vi.stubGlobal('prksOfflineRuntimeSubscribe', (fn: typeof answer) => {
    answer = fn
    return () => {}
  })
})
afterEach(() => {
  chooseAnimations('system')
  chooseStopButton(true)
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const show = (props: InstanceType<typeof PrksPageState>['$props']) => mount(PrksPageState, { props, attachTo: document.body })

describe('PrksPageState', () => {
  it('says which page waits for the connection, and that it is back', async () => {
    const state = show({ kind: 'offline', reason: 'People not available offline', page: 'People' })
    expect(state.get('h1').text()).toBe('You are offline')
    expect(state.text()).toContain('We will load People as soon as the connection is back.')
    expect(state.text()).toMatch(/People not available offline · \d/)
    expect(state.get('[data-prks-picture="plug"]').classes()).not.toContain('is-joined')
    answer('online')
    await nextTick()
    expect(state.get('[role="status"]').text()).toBe('You are back')
    expect(state.get('[data-prks-picture="plug"]').classes()).toContain('is-joined')
  })

  it.each(['offline', 'unsaved'] as const)('lets the reconnect load a page that is %s again', (kind) => {
    expect(show({ kind, reason: 'No copy' }).attributes('data-prks-role')).toBe('offline-unavailable')
    expect(show({ kind, reason: 'No copy', onRetry: () => {} }).attributes('data-prks-role')).toBeUndefined()
  })

  it('opens the page of its own pane again', async () => {
    const navigate = vi.fn()
    vi.stubGlobal('prksNavigate', navigate)
    vi.stubGlobal('prksContextFromElement', (element: Element) =>
      element.isConnected ? { tabId: 'side', lastResolvedRoute: { canonicalHash: '#/people' } } : null)
    const state = show({ kind: 'failed', reason: 'People: server error 500.', page: 'People' })
    expect(state.text()).toContain('We could not open People this time.')
    expect(state.text()).toMatch(/server error 500 · /)
    await state.get('#prks-route-retry').trigger('click')
    expect(navigate).toHaveBeenCalledWith('#/people', { replace: true, tabId: 'side' })
  })

  it('names the missing record and offers the search and its list', async () => {
    const state = show({ kind: 'missing', reason: 'Person not found', record: 'person', list: { label: 'People', href: '#/people' } })
    expect(state.text()).toContain('This person is gone, or the link has a mistake in it.')
    expect(state.findAll('a').map((link) => [link.text(), link.attributes('href')])).toEqual([['Search', '#/search'], ['Open People', '#/people']])
    expect(state.find('[id^="prks-route"]').exists()).toBe(false)
    expect(await axeViolations(state.element, ['aria-hidden-focus', 'button-name', 'link-name', 'heading-order'])).toEqual([])
  })

  it('shows an address that belongs to no page as text', () => {
    const state = show({ kind: 'missing', reason: 'Page not found', address: '#/<b>x</b>' })
    expect(state.text()).toContain('#/<b>x</b>')
    expect(state.find('b').exists()).toBe(false)
  })

  it('stops the movement on this device and keeps the focus in the state', async () => {
    const state = show({ kind: 'missing', reason: 'File not found', record: 'file' })
    const stop = state.findAll('button').find((button) => button.text() === 'Stop animations')!
    await stop.trigger('click')
    await nextTick()
    expect(animationsReduced.value).toBe(true)
    expect(localStorage.getItem('prks-animations')).toBe('reduced')
    expect(state.text()).not.toContain('Stop animations')
    expect(document.activeElement).toBe(state.get('h1').element)
  })

  it('has no Stop button once its switch is off, and has it again with the switch on', async () => {
    vi.stubGlobal('prksBrowserScope', { current: () => 'scope', signedOut: () => false })
    const state = show({ kind: 'missing', reason: 'File not found', record: 'file' })
    expect(state.text()).toContain('Stop animations')
    chooseStopButton(false)
    await nextTick()
    expect(state.text()).not.toContain('Stop animations')
    expect(animationsReduced.value).toBe(false)
    chooseStopButton(true)
    await nextTick()
    expect(state.text()).toContain('Stop animations')
  })

  it.each<[string, Window['prksBrowserScope']]>([
    ['there is no account, as on the setup page', undefined],
    ['nobody is signed in', { current: () => null, signedOut: () => false }],
    ['the session ended', { current: () => 'scope', signedOut: () => true }],
  ])('keeps the Stop button when %s', (_name, scope) => {
    vi.stubGlobal('prksBrowserScope', scope)
    chooseStopButton(false)
    expect(show({ kind: 'missing', reason: 'File not found', record: 'file' }).text()).toContain('Stop animations')
  })
})
