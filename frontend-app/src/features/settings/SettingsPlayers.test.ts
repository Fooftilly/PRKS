import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readPlayerSites } from '../player-sites/sites'
import { allowEveryPlayer, everyPlayerAllowed } from '../work/allowed-players'
import { activateSettingsCategory, resetSettingsNavigationForTests } from './navigation'
import SettingsPlayers from './SettingsPlayers.vue'

const TUBE = { id: 'site-1', host: 'tube.example.org', player_host: 'tube.example.org', page_forms: ['/w/{id}'], peertube: true, own_network: false, enabled: true }
const PLAYER = 'https://tube.example.org/videos/embed/abc'
let sites: { off: string[]; added: unknown[] }
let refusal: { status: number; code: string } | null
let sent: Array<{ method: string; url: string; body: Record<string, unknown> | null }>
let wrapper: VueWrapper | undefined

beforeEach(() => {
  sites = { off: ['dailymotion'], added: [] }
  refusal = null
  sent = []
  allowEveryPlayer(false)
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null
    if (method !== 'GET') sent.push({ method, url: String(url), body })
    const answer = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status })
    if (method === 'POST' && refusal) return answer({ error: 'no', code: refusal.code }, refusal.status)
    if (String(url).endsWith('/check')) return answer({ host: TUBE.host, player_host: TUBE.player_host, player: PLAYER })
    if (method === 'POST') sites = { ...sites, added: [TUBE] }
    if (method === 'DELETE') sites = { ...sites, added: [] }
    if (method === 'PATCH') sites = { ...sites, off: body!.enabled ? [] : ['ted'] }
    return answer(method === 'DELETE' ? { deleted: TUBE.id } : sites)
  })
  activateSettingsCategory('players')
})
afterEach(() => {
  wrapper?.unmount()
  resetSettingsNavigationForTests()
  vi.unstubAllGlobals()
})

async function open(owns = true): Promise<VueWrapper> {
  wrapper = mount(SettingsPlayers, { props: { owns }, attachTo: document.body })
  await flushPromises()
  return wrapper
}

async function check(panel: VueWrapper, address = 'https://tube.example.org/w/abc'): Promise<void> {
  await panel.get('#prks-player-address').setValue(address)
  await panel.get('form').trigger('submit')
  await flushPromises()
}

describe('Settings, Players', () => {
  it('switches a known site, and shows what the server answers', async () => {
    const panel = await open()
    const on = (id: string) => panel.get(`[data-prks-player-site="${id}"] [role="switch"]`)
    expect([on('youtube').attributes('aria-checked'), on('dailymotion').attributes('aria-checked')]).toEqual(['true', 'false'])
    await on('ted').trigger('click')
    await flushPromises()
    expect(sent).toEqual([{ method: 'PATCH', url: '/api/player-sites/ted', body: { enabled: false } }])
    expect(on('ted').attributes('aria-checked')).toBe('false')
  })

  it('adds a site only after its test, and removes it after a question', async () => {
    const panel = await open()
    expect(panel.get<HTMLFormElement>('form').element.noValidate).toBe(true)
    await check(panel, 'tube.example.org/w/abc')
    expect(sites.added).toEqual([])
    expect(panel.get('iframe').attributes('src')).toBe(`/api/player-sites/test-frame?${new URLSearchParams({ player: PLAYER }).toString()}`)
    expect(document.activeElement).toBe(panel.get('[data-prks-player-test]').element)
    await panel.get('[data-prks-player-allow]').trigger('click')
    await flushPromises()
    expect(sent.at(-1)).toEqual({ method: 'POST', url: '/api/player-sites', body: { url: 'https://tube.example.org/w/abc', own_network: false, player_host: TUBE.player_host } })
    expect(panel.find('iframe').exists()).toBe(false)
    expect(panel.get('[data-prks-player-site="site-1"]').text()).toContain('PeerTube')
    const confirm = vi.fn(async () => false)
    vi.stubGlobal('prksConfirmDestructive', confirm)
    const remove = () => panel.get('[data-prks-player-site="site-1"] .prks-btn').trigger('click')
    await remove()
    await flushPromises()
    expect(sites.added).toHaveLength(1)
    confirm.mockResolvedValue(true)
    await remove()
    await flushPromises()
    expect(panel.find('[data-prks-player-site="site-1"]').exists()).toBe(false)
  })

  it('leaves a form that changed while a site was being allowed', async () => {
    const panel = await open()
    await check(panel)
    const answer = globalThis.fetch
    let go = () => {}
    const gate = new Promise<void>((resolve) => { go = resolve })
    vi.stubGlobal('fetch', async (...asked: Parameters<typeof fetch>) => { await gate; return answer(...asked) })
    await panel.get('[data-prks-player-allow]').trigger('click')
    const field = panel.get<HTMLInputElement>('#prks-player-address')
    await field.setValue('https://other.example/w/1')
    ;(document.activeElement as HTMLElement | null)?.blur()
    go()
    await flushPromises()
    expect(field.element.value).toBe('https://other.example/w/1')
    expect(document.activeElement).toBe(document.body)
    expect(panel.find('[data-prks-player-site="site-1"]').exists()).toBe(true)
  })

  it('does not bring a removed site back from an older read', async () => {
    sites = { off: [], added: [TUBE] }
    const panel = await open()
    const answer = globalThis.fetch
    const old = new Response(JSON.stringify(sites))
    let go = () => {}
    const gate = new Promise<void>((resolve) => { go = resolve })
    let first = true
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (first && (init?.method ?? 'GET') === 'GET') { first = false; await gate; return old }
      return answer(url, init)
    })
    void readPlayerSites()
    await flushPromises()
    vi.stubGlobal('prksConfirmDestructive', async () => true)
    await panel.get('[data-prks-player-site="site-1"] .prks-btn').trigger('click')
    await flushPromises()
    go()
    await flushPromises()
    expect(panel.find('[data-prks-player-site="site-1"]').exists()).toBe(false)
  })

  it('takes a removed site away also when the list cannot be read after it', async () => {
    sites = { off: [], added: [TUBE] }
    const panel = await open()
    const answer = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') throw new TypeError('offline')
      return answer(url, init)
    })
    vi.stubGlobal('prksConfirmDestructive', async () => true)
    await panel.get('[data-prks-player-site="site-1"] .prks-btn').trigger('click')
    await flushPromises()
    expect(panel.find('[data-prks-player-site="site-1"]').exists()).toBe(false)
  })

  it('asks a site in a private network only after the Owner says so', async () => {
    const panel = await open()
    expect(panel.find('[data-prks-own-network]').exists()).toBe(false)
    refusal = { status: 409, code: 'PLAYER_SITE_PRIVATE' }
    await check(panel)
    expect(panel.get('[role="alert"]').text()).toContain('private network')
    refusal = null
    await panel.get('[data-prks-own-network]').setValue(true)
    await panel.get('form').trigger('submit')
    await flushPromises()
    expect(sent.map(({ body }) => body?.own_network)).toEqual([false, true])
    expect(panel.find('iframe').exists()).toBe(true)
    // The word was for this address.
    await panel.get('#prks-player-address').setValue('https://other.example/w/1')
    expect(panel.find('[data-prks-own-network]').exists()).toBe(false)
    expect(panel.find('iframe').exists()).toBe(false)
  })

  it.each([
    ['PLAYER_SITE_FORBIDS', 'does not let other sites show its player'],
    ['PLAYER_SITE_NO_PLAYER', 'no player it can use'],
    ['PLAYER_SITE_SHORT_LINK', 'short link'],
    ['PLAYER_SITE_UNREACHABLE', 'does not answer'],
  ])('says why after %s', async (code, text) => {
    refusal = { status: 422, code }
    const panel = await open()
    await check(panel)
    expect(panel.get('[role="alert"]').text()).toContain(text)
    expect(panel.find('iframe').exists()).toBe(false)
  })

  it('shows a member who is not an owner the sites and nothing to change', async () => {
    sites = { off: ['ted'], added: [TUBE] }
    const panel = await open(false)
    expect(panel.get('[data-prks-player-site="ted"]').text()).toContain('Off')
    expect(panel.get('[data-prks-player-site="site-1"]').text()).toContain('On')
    expect(panel.find('form').exists()).toBe(false)
    expect(panel.findAll('button').map((button) => button.attributes('id'))).toEqual(['prks-setting-player-after-play'])
    await panel.get('#prks-setting-player-after-play').trigger('click')
    expect(everyPlayerAllowed()).toBe(true)
  })
})
