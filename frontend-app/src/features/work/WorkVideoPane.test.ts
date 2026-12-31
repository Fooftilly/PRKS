import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { takePlayerSites } from '../player-sites/sites'
import { allowEveryPlayer, allowPlayer } from './allowed-players'
import WorkVideoPane from './WorkVideoPane.vue'

let state = 'online'
let tell: (state: string) => void = () => {}

const tube = { id: 'site-1', host: 'tube.example.org', playerHost: 'tube.example.org', pageForms: ['/w/{id}'], peertube: true, ownNetwork: false, enabled: true }

beforeEach(() => {
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 503 }))
  allowEveryPlayer(false)
  takePlayerSites({ off: [], added: [] })
  allowPlayer('youtube', true)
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

describe('WorkVideoPane before Play', () => {
  const vimeo = { provider: 'vimeo', providerId: '12-abcdef', sourceUrl: '', picture: 'https://i.example/1.jpg' }
  beforeEach(() => {
    localStorage.clear()
    allowPlayer('vimeo', false)
    vi.stubGlobal('prksSafeWorkThumbSrc', (src: string) => `/api/remote-images?url=${src}`)
  })

  it('loads nothing from the site until Play is pressed, and asks again for another video', async () => {
    const pane = mount(WorkVideoPane, { props: { source: vimeo } })
    expect(pane.find('iframe').exists()).toBe(false)
    expect(pane.get('img').attributes('src')).toBe('/api/remote-images?url=https://i.example/1.jpg')
    const button = pane.get('[data-prks-video-play]')
    expect(button.text()).toBe('Play from vimeo.com')
    expect(pane.get(`#${button.attributes('aria-describedby')}`).text()).toContain('Nothing is loaded from Vimeo until you press Play.')
    await button.trigger('click')
    expect(pane.get('iframe').attributes('src')).toBe('https://player.vimeo.com/video/12?h=abcdef&autoplay=1')
    await pane.setProps({ source: { ...vimeo, providerId: '13' } })
    expect(pane.find('iframe').exists()).toBe(false)
  })

  it('remembers a site that may always play, and keeps the player when that ends', async () => {
    const pane = mount(WorkVideoPane, { props: { source: vimeo } })
    const always = pane.get<HTMLInputElement>('input[type="checkbox"]')
    await always.setValue(true)
    const player = pane.get('iframe')
    expect(player.attributes('src')).toBe('https://player.vimeo.com/video/12?h=abcdef')
    expect(JSON.parse(localStorage.getItem('prks.ui.allowedPlayers')!)).toContain('vimeo')
    const other = mount(WorkVideoPane, { props: { source: { provider: 'ted', providerId: 'a_b', sourceUrl: '' } } })
    expect(other.find('iframe').exists()).toBe(false)
    await always.setValue(false)
    expect(pane.get('iframe').element).toBe(player.element)
    expect(mount(WorkVideoPane, { props: { source: vimeo } }).find('iframe').exists()).toBe(false)
  })

  it('stands without a picture that does not load', async () => {
    const pane = mount(WorkVideoPane, { props: { source: vimeo } })
    await pane.get('img').trigger('error')
    expect(pane.find('img').exists()).toBe(false)
    expect(pane.find('[data-prks-video-play]').exists()).toBe(true)
  })
})

describe('WorkVideoPane of the Internet Archive', () => {
  it('opens a book in the height of the pane, and says what the archive sees', async () => {
    localStorage.clear()
    allowPlayer('archive', false)
    const pane = mount(WorkVideoPane, { props: { source: { provider: 'archive', providerId: 'goody', sourceUrl: '' } } })
    expect(pane.text()).toContain('Nothing is loaded from the Internet Archive until you open it.')
    expect(pane.text()).toContain('Always open the Internet Archive here')
    await pane.get('[data-prks-video-play]').trigger('click')
    expect(pane.get('iframe').attributes('src')).toBe('https://archive.org/embed/goody?playlist=1&autoplay=1')
    expect(pane.get('.prks-work-video-frame').classes()).toContain('prks-work-video-frame--fill')
  })

  it('asks for the picture again when the server has the file', async () => {
    let tellSync: (event: unknown) => void = () => {}
    vi.stubGlobal('prksSync', { subscribe: (fn: typeof tellSync) => { tellSync = fn; return () => {} } })
    vi.stubGlobal('prksSafeWorkThumbSrc', (src: string) => src)
    allowPlayer('archive', false)
    const pane = mount(WorkVideoPane, { props: { source: { provider: 'archive', providerId: 'goody', sourceUrl: '', picture: '/p.jpg' } } })
    await pane.get('img').trigger('error')
    expect(pane.find('img').exists()).toBe(false)
    tellSync({ relayed: { acknowledged: 'op', operation: 'CREATE_WORK' } })
    await nextTick()
    expect(pane.find('img').exists()).toBe(true)
  })
})

describe('WorkVideoPane and the sites of the Library', () => {
  it('shows a video of an added site in the page of PRKS, and a link once the site is gone', async () => {
    takePlayerSites({ off: [], added: [tube] })
    const pane = mount(WorkVideoPane, { props: { source: { provider: '', providerId: '', sourceUrl: 'https://tube.example.org/w/abc?start=5' } } })
    const button = pane.get('[data-prks-video-play]')
    expect(button.text()).toBe('Play from tube.example.org')
    await button.trigger('click')
    expect(pane.get('iframe').attributes('src')).toBe('/api/player-sites/site-1/frame?video=abc&autoplay=1')
    takePlayerSites({ off: [], added: [{ ...tube, enabled: false }] })
    await nextTick()
    expect(pane.find('iframe').exists()).toBe(false)
    expect(pane.get('a').attributes()).toMatchObject({ href: 'https://tube.example.org/w/abc?start=5', target: '_blank' })
  })

  it('makes a link of a known site that is switched off, also where it always played', async () => {
    const pane = show()
    expect(pane.find('iframe').exists()).toBe(true)
    takePlayerSites({ off: ['youtube'], added: [] })
    await nextTick()
    expect(pane.find('iframe').exists()).toBe(false)
    expect(pane.text()).toContain('YouTube is switched off for this library.')
    expect(pane.get('a').attributes('href')).toBe('https://www.youtube.com/watch?v=abcdefghijk')
  })

  it('loads nothing by itself before it knows the sites of the Library', async () => {
    vi.resetModules()
    const allowed = await import('./allowed-players')
    allowed.allowPlayer('youtube', true)
    const { default: Pane } = await import('./WorkVideoPane.vue')
    const sites = await import('../player-sites/sites')
    const pane = mount(Pane, { props: { source: { provider: 'youtube', providerId: 'abcdefghijk', sourceUrl: '' } } })
    expect(pane.find('iframe').exists()).toBe(false)
    allowed.allowPlayer('youtube', false)
    await nextTick()
    await pane.get('[data-prks-video-play]').trigger('click')
    await flushPromises()
    expect(pane.find('iframe').exists()).toBe(false)
    expect(pane.get('[role="status"]').text()).toContain('Your notes still work')
    sites.takePlayerSites({ off: [], added: [] })
    await nextTick()
    expect(pane.find('iframe').exists()).toBe(true)
  })

  it('names the host that sends the player, and asks again when another one does', async () => {
    const source = { provider: '', providerId: '', sourceUrl: 'https://tube.example.org/w/abc' }
    takePlayerSites({ off: [], added: [{ ...tube, playerHost: 'cdn.example.net' }] })
    const pane = mount(WorkVideoPane, { props: { source } })
    expect(pane.get('[data-prks-video-play]').text()).toBe('Play from cdn.example.net')
    await pane.get('input[type="checkbox"]').setValue(true)
    expect(pane.find('iframe').exists()).toBe(true)
    takePlayerSites({ off: [], added: [{ ...tube, playerHost: 'other.example.net' }] })
    expect(mount(WorkVideoPane, { props: { source } }).find('iframe').exists()).toBe(false)
    await nextTick()
    expect(pane.find('iframe').exists()).toBe(false)
  })

  it('loads every player at once when the device is set to that, and has no box for one site', async () => {
    allowEveryPlayer(true)
    const pane = mount(WorkVideoPane, { props: { source: { provider: 'ted', providerId: 'a_b', sourceUrl: '' } } })
    expect(pane.find('iframe').exists()).toBe(true)
    expect(pane.find('.work-video-always').exists()).toBe(false)
  })
})

describe('the permission of a site', () => {
  const stored = (sites: string[]) => {
    localStorage.setItem('prks.ui.allowedPlayers', JSON.stringify(sites))
    window.dispatchEvent(new StorageEvent('storage', { key: 'prks.ui.allowedPlayers' }))
  }
  const pane = (provider: string, id: string) => mount(WorkVideoPane, { props: { source: { provider, providerId: id, sourceUrl: '' } } })

  it('cleared in another tab keeps the players that are there and stops the next one', async () => {
    stored(['youtube', 'vimeo'])
    const first = pane('youtube', 'one')
    const second = pane('youtube', 'two')
    stored(['vimeo'])
    await nextTick()
    expect([first, second].map((one) => one.find('iframe').exists())).toEqual([true, true])
    await second.setProps({ source: { provider: 'youtube', providerId: 'three', sourceUrl: '' } })
    expect(second.find('iframe').exists()).toBe(false)
    allowPlayer('ted', true)
    expect(JSON.parse(localStorage.getItem('prks.ui.allowedPlayers')!)).toEqual(['vimeo', 'ted'])
  })

  it('lasts for the page when the browser stores nothing', async () => {
    stored(['vimeo'])
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError') })
    allowPlayer('vimeo', false)
    allowPlayer('ted', true)
    window.dispatchEvent(new StorageEvent('storage', { key: 'prks.ui.allowedPlayers' }))
    expect([pane('vimeo', '12'), pane('ted', 'clocks')].map((one) => one.find('iframe').exists())).toEqual([false, true])
    full.mockRestore()
    allowPlayer('youtube', true)
    expect(JSON.parse(localStorage.getItem('prks.ui.allowedPlayers')!)).toEqual(['ted', 'youtube'])
  })

  it('is still asked for after Try again without a connection', async () => {
    stored([])
    state = 'offline'
    const one = pane('vimeo', '12')
    await one.findAll('button').find((button) => button.text() === 'Try again')!.trigger('click')
    expect(one.find('iframe').exists()).toBe(false)
    expect(one.text()).toContain('Nothing is loaded from Vimeo until you press Play.')
  })

  it('describes each Play with its own site', () => {
    stored([])
    const app = [pane('vimeo', '12'), pane('ted', 'clocks')]
    const ids = app.map((one) => one.get('[data-prks-video-play]').attributes('aria-describedby'))
    expect(new Set(ids).size).toBe(2)
    app.forEach((one, index) => expect(one.get(`[id="${ids[index]}"]`).text()).toContain(['Vimeo', 'TED'][index]))
  })
})
