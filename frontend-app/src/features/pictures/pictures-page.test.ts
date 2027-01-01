import '../../../../frontend/js/research-links.js'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from 'vitest'
import type { PicturePage, PictureRegion, PicturesFrom } from '../../api/pictures'
import { assessDetailEditLeave, detailEditOwnerKey, type EditOwner } from '../detail-edit-leave'
import { prksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'
import { readOnly } from '../library-role/role'
import { followPlaceLink, openPlaces } from '../places/open'
import type { SourcePlace } from '../places/place'
import { PAGES_MAX, picturesOf } from './add'
import { foundRegion, registerMapPlaces } from './map-places'
import OnMapsSection from './OnMapsSection.vue'
import { rightsName } from './rights'
import { picturesOfWork, putPages, recordsBroughtBack } from './pages'
import type { PictureViewEvents } from './viewer'
import WorkPicturesPane from './WorkPicturesPane.vue'

enableAutoUnmount(afterEach)

/** What the page's sign-in scope tells its listeners; set before the import that listens. */
const scope = vi.hoisted(() => {
  const listeners: ((event: { type?: string }) => void)[] = []
  window.prksBrowserScope = { subscribe: (listener) => { listeners.push(listener); return () => {} } }
  return { tell: (type: string) => { for (const listener of listeners) listener({ type }) } }
})

const view = { open: vi.fn(), clear: vi.fn(), turn: vi.fn(), zoomBy: vi.fn(), fullSize: vi.fn(), fit: vi.fn(), move: vi.fn(), show: vi.fn(), destroy: vi.fn() }
let tell: PictureViewEvents
vi.mock('./viewer', () => ({ MOST_ZOOM: 8, pictureView: async (_host: HTMLElement, on: PictureViewEvents) => { tell = on; return view } }))

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const page = (id: string, over: Partial<PicturePage> = {}): PicturePage => ({ asset_id: id, url: `/api/assets/${id}/content?v=1`, name: `${id}.jpg`, format: 'jpg', byte_size: 9, turn: 0, may_keep: over.url === null, changed: ++time, regions: [], transcription_revision: 0, ...over })
interface Asked { method: string; path: string; query: string; body: Record<string, unknown> }
let asked: Asked[]
let answer: (one: Asked) => Response | null
let frames = 1
let photo: { place: 'none' | 'held' | 'unknown'; has_copy: boolean }
let number = 0
let time = 0

beforeEach(() => {
  asked = []
  frames = 1
  photo = { place: 'none', has_copy: false }
  readOnly.value = false
  Object.values(view).forEach((one) => one.mockClear())
  answer = () => null
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const one = {
      method: init.method ?? 'GET', path: String(url).split('?')[0]!, query: String(url).split('?')[1] ?? '',
      body: typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {},
    }
    asked.push(one)
    return answer(one) ?? (one.path.endsWith('/picture') ? json({ width: 1800, height: 2400, tile: 512, tile_height: 512, scales: [1, 2, 4, 8], frames, ...photo })
      : one.path.endsWith('/pages') ? json({ pages: (one.body.pages as { asset_id: string; turn: 0 }[]).map((row) => page(row.asset_id, { turn: row.turn })) })
        : json({}))
  })
})
afterEach(() => { vi.unstubAllGlobals() })

const library: PicturesFrom = { manifest_url: 'https://library.example/m', holder: 'Example Library', rights_url: 'http://creativecommons.org/publicdomain/mark/1.0/', rights_note: '', homepage: 'https://library.example/ms-7', may_search: true, left_out: 0 }

async function show(ids = ['A', 'B', 'C'], place: { kind: 'page'; page: number } | null = null, from: PicturesFrom | null = null, mayKeep = true) {
  const workId = `W-${++number}`
  const pictures = picturesOfWork({ id: workId, pictures: ids.map((id) => page(id, from ? { url: null, format: null, byte_size: null, name: `${id}r`, may_keep: mayKeep } : {})), pictures_from: from })!
  const pane = mount(WorkPicturesPane, { attachTo: document.body, props: { workId, title: 'Letters', pictures, place } })
  await flushPromises()
  return pane
}
type Pane = Awaited<ReturnType<typeof show>>
const order = (pane: Pane) => pane.findAll('[data-page]').map((one) => one.attributes('data-page'))
const now = (pane: Pane) => pane.get('[aria-current="page"]').attributes('data-page')
const arranged = () => asked.filter(({ method }) => method === 'PUT').map(({ body }) => body)
const press = async (pane: Pane, selector: string) => {
  await pane.get(selector).trigger('click')
  await flushPromises()
}
async function choose(pane: Pane, action: string) {
  pane.get('[data-page-menu]').element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await flushPromises()
  const entry = document.querySelector<HTMLElement>(`[data-page-action="${action}"]`)
  if (!entry) throw new Error(`No ${action}`)
  entry.click()
  await vi.waitFor(() => { if (document.querySelector('[data-page-action]')) throw new Error('open') })
  await flushPromises()
}

describe('the page of a source of pictures', () => {
  it('opens a page from the row and with the keyboard', async () => {
    const pane = await show()
    expect(view.open).toHaveBeenLastCalledWith('A', expect.objectContaining({ width: 1800 }), 0)
    await press(pane, '[data-page="C"]')
    expect(view.open.mock.lastCall![0]).toBe('C')
    expect(pane.get('[data-page-now]').text()).toBe('Page 3 of 3')
    const stage = pane.get('[data-picture-view]')
    await stage.trigger('keydown', { key: 'PageUp' })
    expect([now(pane), stage.attributes('aria-label')]).toEqual(['B', 'Page 2, B.jpg'])
    const canvas = stage.element.appendChild(document.createElement('div'))
    for (const [key, shown] of [['PageUp', 'A'], ['PageDown', 'B']] as const) {
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
      await flushPromises()
      expect(now(pane)).toBe(shown)
    }
    for (const key of ['+', '-', '0', '1', 'ArrowDown']) await stage.trigger('keydown', { key })
    expect([view.zoomBy.mock.calls.length, view.fit.mock.calls.length, view.fullSize.mock.calls.length, view.move.mock.calls]).toEqual([2, 1, 1, [[0, 0.2]]])
    await pane.get('[data-page="B"]').trigger('keydown', { key: 'Home' })
    expect(now(pane)).toBe('A')
    tell.zoomed(0.253)
    await flushPromises()
    expect(pane.get('[data-zoom]').text()).toBe('25%')
  })

  it('keeps the picture itself as the place, and opens it in a new order', async () => {
    const save = vi.fn()
    window.prksReadingPlaces = { open: () => ({ page: 2, picture: 'C' }), save }
    const pane = await show()
    expect(now(pane)).toBe('C')
    await press(pane, '[data-page="B"]')
    expect(save).toHaveBeenCalledWith('A', { page: 2, picture: 'B' }, expect.any(Number))
    delete window.prksReadingPlaces
  })

  it('leaves the place alone when the user does not want it remembered', async () => {
    const save = vi.fn()
    window.prksReadingPlaces = { open: () => ({ page: 2, picture: 'C' }), save }
    vi.stubGlobal('prksGetPdfRememberLastPageEnabled', () => false)
    const pane = await show()
    expect(now(pane)).toBe('A')
    await press(pane, '[data-page="B"]')
    expect(save).not.toHaveBeenCalled()
    delete window.prksReadingPlaces
  })

  it('shows no other picture while the chosen one is on its way', async () => {
    const pane = await show()
    view.clear.mockClear()
    await pane.get('[data-page="B"]').trigger('click')
    expect([view.clear.mock.calls.length, view.open.mock.lastCall![0]]).toEqual([1, 'A'])
    await flushPromises()
    await press(pane, '[data-page="A"]')
    expect([view.clear.mock.calls.length, view.open.mock.lastCall![0]]).toEqual([1, 'A'])
  })

  it('takes no more pictures than a source has room for', async () => {
    const pane = await show(Array.from({ length: PAGES_MAX - 1 }, (_, at) => `P${at}`))
    const input = pane.get('.page-strip input[type=file]')
    Object.defineProperty(input.element, 'files', { value: ['1.jpg', '2.jpg'].map((name) => new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], name)), configurable: true })
    await input.trigger('change')
    await vi.waitFor(() => { expect(pane.get('[role="alert"]').text()).toContain('A source has room for 2,000 pictures.') })
    expect(asked.some(({ method }) => method === 'POST')).toBe(false)
  })

  it('forgets a dragged page when the pages change meanwhile', async () => {
    const pane = await show()
    const dataTransfer = { setData: () => {}, types: [] }
    const row = (id: string) => pane.get(`.page-strip__item:has([data-page="${id}"])`)
    await row('B').trigger('dragstart', { dataTransfer })
    const { pages } = pane.props().pictures
    putPages(pane.props().workId, [pages[1]!, pages[0]!, pages[2]!].map((one) => page(one.asset_id)))
    await flushPromises()
    await row('C').trigger('dragover', { dataTransfer })
    await row('C').trigger('drop', { dataTransfer })
    await flushPromises()
    expect([order(pane), arranged()]).toEqual([['B', 'A', 'C'], []])
  })

  it('shows the pages of a restored backup, although they are older', async () => {
    const backup = ['A', 'B'].map((id) => page(id))
    const pane = await show()
    const { workId, pictures } = pane.props()
    const shown = () => pictures.pages.map((one) => one.asset_id)
    putPages(workId, backup)
    scope.tell('role')
    expect(shown()).toEqual(['A', 'B', 'C'])
    scope.tell('epoch')
    expect(shown()).toEqual(['A', 'B'])
    putPages(workId, backup.slice(0, 1))
    expect(shown()).toEqual(['A'])
  })

  it('orders, turns and deletes pages', async () => {
    vi.stubGlobal('prksConfirmDestructive', vi.fn(async () => true))
    const drop = vi.fn()
    vi.stubGlobal('prksOfflineMarkEntityChanged', drop)
    const cards = ['prksMarkWorkBrowseDisplayChanged', 'prksMarkFoldersDomainChanged', 'prksMarkPeopleDomainChanged', 'prksMarkPersonGroupsDomainChanged']
      .map((name) => { const mark = vi.fn(); vi.stubGlobal(name, mark); return mark })
    const pane = await show()
    await press(pane, '[data-turn-left]')
    expect(drop.mock.calls).toEqual([['work', pane.props('workId'), { refill: true }]])
    // Their cards show how many pictures the source has.
    cards.forEach((mark) => expect(mark).toHaveBeenCalledOnce())
    expect(arranged()).toEqual([{
      base: ['A', 'B', 'C'].map((id) => ({ asset_id: id, turn: 0, changed: expect.any(Number) as number })),
      pages: [{ asset_id: 'A', turn: 270 }, { asset_id: 'B', turn: 0 }, { asset_id: 'C', turn: 0 }],
    }])
    expect(view.turn).toHaveBeenLastCalledWith(270)
    expect(pane.get('[data-page="A"] img').attributes('src')).toBe('/api/assets/A/picture/small?turn=270')
    await choose(pane, 'later')
    expect([order(pane), now(pane)]).toEqual([['B', 'A', 'C'], 'A'])
    await choose(pane, 'delete')
    expect([order(pane), now(pane)]).toEqual([['B', 'C'], 'C'])
  })

  it('keeps the page when the user does not confirm', async () => {
    vi.stubGlobal('prksConfirmDestructive', vi.fn(async () => false))
    const pane = await show()
    await choose(pane, 'delete')
    expect(arranged()).toEqual([])
  })

  it('shows what somebody else changed meanwhile, in every pane', async () => {
    const pane = await show()
    const { workId, pictures } = pane.props()
    const beside = mount(WorkPicturesPane, { attachTo: document.body, props: { workId, title: 'Letters', pictures } })
    answer = ({ method }) => (method === 'PUT' ? json({ error: 'The pages changed.', code: 'PAGES_CHANGED', pages: [page('C'), page('D')] }, 409) : null)
    await press(pane, '[data-turn-right]')
    expect(pane.get('[role="alert"]').text()).toContain('Somebody changed the pages')
    expect([order(pane), order(beside)]).toEqual([['C', 'D'], ['C', 'D']])
  })

  it('keeps a change when an older read of the file comes later', async () => {
    const pane = await show()
    const older = [page('A'), page('B'), page('C')]
    await choose(pane, 'later')
    expect(order(pane)).toEqual(['B', 'A', 'C'])
    picturesOfWork({ id: pane.props('workId'), pictures: older })
    await flushPromises()
    expect(order(pane)).toEqual(['B', 'A', 'C'])
    picturesOfWork({ id: pane.props('workId'), pictures: [page('C')] })
    await flushPromises()
    expect(order(pane)).toEqual(['C'])
  })

  it('offers Retry when a part of the picture does not come', async () => {
    const pane = await show()
    tell.failed()
    await flushPromises()
    expect(pane.get('.work-pictures__problem').text()).toContain('could not get the picture')
    await press(pane, '.work-pictures__problem button')
    expect(view.open).toHaveBeenCalledTimes(2)
    expect(pane.find('.work-pictures__problem').exists()).toBe(false)
  })

  it('gives a Reader the pages and the original, and no change', async () => {
    readOnly.value = true
    const pane = await show()
    expect(pane.find('[data-turn-right], [data-add-pages]').exists()).toBe(false)
    pane.get('[data-page-menu]').element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()
    expect([...document.querySelectorAll('[data-page-action]')].map((one) => one.textContent)).toEqual(['Compare with another picture', 'Download the original'])
  })

  const openMenu = async (pane: Pane) => {
    pane.get('[data-page-menu]').element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()
  }
  const placeNote = () => document.querySelector('[data-place]')?.textContent
  const item = (id: string) => document.querySelector<HTMLButtonElement>(`[data-page-action="${id}"]`)

  it('holds the original back until PRKS knows if it holds its place', async () => {
    let reply = (_one: Response) => {}
    const usual = window.fetch
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => (String(url).endsWith('/picture') ? new Promise<Response>((resolve) => { reply = resolve }) : usual(url, init)))
    const pane = await show(['P'])
    await openMenu(pane)
    expect([placeNote(), item('download')!.hasAttribute('data-disabled')]).toEqual(['PRKS checks if this photo holds the place where it was taken.', true])
    reply(json({ width: 1800, height: 2400, tile: 512, tile_height: 512, scales: [1, 2, 4, 8], frames: 1, place: 'held', has_copy: true }))
    await flushPromises()
    expect([placeNote(), item('download')!.hasAttribute('data-disabled'), !!item('copy')]).toEqual(['This photo holds the place where it was taken.', false, true])
  })

  it('warns before a download when it could not check, and for a file with several pictures', async () => {
    answer = ({ path }) => (path.endsWith('/picture') ? json({ error: 'No' }, 503) : null)
    const lost = await show(['P'])
    await openMenu(lost)
    expect([placeNote(), item('download')!.hasAttribute('data-disabled'), item('copy')]).toEqual(['PRKS cannot tell if this file holds the place where it was taken.', false, null])
    lost.unmount()
    answer = () => null
    frames = 2
    photo = { place: 'held', has_copy: true }
    const scan = await show(['Q'])
    await openMenu(scan)
    expect([placeNote(), item('copy')!.textContent]).toEqual(['This file holds the place where a picture in it was taken.', 'Download the first picture without the place'])
    scan.unmount()
    frames = 1
    photo = { place: 'held', has_copy: false }
    await openMenu(await show(['R']))
    expect([placeNote(), item('copy')]).toEqual(['This photo holds the place where it was taken. The picture is too long for a copy without the place.', null])
  })

  it('says that a photo holds its place, and gives a copy without it', async () => {
    photo = { place: 'held', has_copy: true }
    const pane = await show(['P'])
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    await openMenu(pane)
    expect(placeNote()).toBe('This photo holds the place where it was taken.')
    document.querySelector<HTMLElement>('[data-page-action="copy"]')!.click()
    await vi.waitFor(() => { expect(clicked).toHaveBeenCalledOnce() })
    const link = clicked.mock.contexts[0] as HTMLAnchorElement
    expect([link.getAttribute('href'), link.download]).toEqual(['/api/assets/P/picture/copy', 'P.jpg'])
    clicked.mockRestore()
  })

  it.each([['download', '/api/assets/A/content?v=1', 'A.jpg'], ['copy', '/api/assets/A/picture/copy', 'A.jpg']])(
    'keeps to the page of the menu for %s when that page goes before the menu has closed', async (action, href, name) => {
      photo = { place: 'held', has_copy: true }
      const pane = await show(['A', 'B'])
      const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
      await openMenu(pane)
      document.querySelector<HTMLElement>(`[data-page-action="${action}"]`)!.click()
      putPages(pane.props('workId'), [page('B')])
      await vi.waitFor(() => { expect(clicked).toHaveBeenCalledOnce() })
      const link = clicked.mock.contexts[0] as HTMLAnchorElement
      expect([now(pane), link.getAttribute('href'), link.download]).toEqual(['B', href, name])
      clicked.mockRestore()
    })

  it('deletes no other page when that of the menu goes before the menu has closed', async () => {
    const ask = vi.fn(async () => true)
    vi.stubGlobal('prksConfirmDestructive', ask)
    const pane = await show(['A', 'B', 'C'])
    await openMenu(pane)
    document.querySelector<HTMLElement>('[data-page-action="delete"]')!.click()
    putPages(pane.props('workId'), [page('B'), page('C')])
    await vi.waitFor(() => { if (document.querySelector('[data-page-action]')) throw new Error('open') })
    await flushPromises()
    expect([ask.mock.calls.length, arranged()]).toEqual([0, []])
  })

  it('says that a file holds more pictures, and that a picture did not come', async () => {
    frames = 3
    const pane = await show(['F'])
    expect(pane.get('[data-frames]').text()).toContain('This file holds 3 pictures.')
    answer = () => { throw new TypeError('offline') }
    const lost = await show(['G', 'H'])
    expect(lost.get('.work-pictures__problem').text()).toContain('PRKS could not get the picture.')
    answer = () => null
    await press(lost, '.work-pictures__problem button')
    expect(lost.find('.work-pictures__problem').exists()).toBe(false)
  })

  it('opens the page of a followed link, and tells one that is gone', async () => {
    const say = vi.fn()
    vi.stubGlobal('prksAlertMessage', say)
    expect(now(await show(['A', 'B'], { kind: 'page', page: 2 }))).toBe('B')
    expect(say).not.toHaveBeenCalled()
    expect(now(await show(['A', 'B'], { kind: 'page', page: 9 }))).toBe('A')
    expect(say).toHaveBeenCalledWith('The file has 2 pages. PRKS opened its start.', 'page 9 is not in this file')
  })

  it('is a place for the notes beside it', async () => {
    const pane = await show(['A', 'B'])
    const { workId } = pane.props()
    pane.element.getClientRects = () => [{}] as unknown as DOMRectList
    document.body.getClientRects = () => [{}] as unknown as DOMRectList
    const owner = { tabId: 't', root: document.body, getEntity: () => ({ id: workId, title: 'Letters' }) }
    vi.stubGlobal('prksForEachLiveTabContext', (run: (one: unknown) => void) => { run(owner) })
    const link = Object.assign(document.createElement('a'), { href: `#/works/${workId}` })
    link.dataset.prksPlace = 'page=2'
    expect(followPlaceLink(link, 't')).toBe('shown')
    await flushPromises()
    expect(now(pane)).toBe('B')
    expect(openPlaces('t')).toEqual([expect.objectContaining({ workId, place: { kind: 'page', page: 2 }, label: 'page 2' })])
    const marked = region('E', { number: 3 })
    picturesOfWork({ id: workId, pictures: [page('A'), page('B', { regions: [marked] })] })
    tell.placed({ a: 100, b: 0, c: 0, d: 200, e: 0, f: 0 })
    tell.clicked({ x: 20, y: 40 })
    expect(openPlaces('t')).toEqual([expect.objectContaining({ place: { kind: 'page', page: 2, region: marked.id }, label: 'page 2, region 3', icon: 'square-dashed' })])
    picturesOfWork({ id: workId, pictures: [page('A'), page('B', { regions: [{ ...marked, name: 'Customs Tower' }] })] })
    await pane.vm.$nextTick()
    expect(openPlaces('t')).toEqual([expect.objectContaining({ label: 'Customs Tower', icon: 'map-pin' })])
  })
})

const ID = (letter: string) => `RG-${letter.repeat(32)}`
const region = (letter: string, over: Partial<PictureRegion> = {}): PictureRegion => ({
  id: ID(letter), number: 1, shape: 'rect', points: [0.1, 0.1, 0.5, 0.3], color: '#ffcd45', name: '', comment: '', revision: 1, links: [], same: [], same_total: over.same?.length ?? 0, ...over,
})
/** The picture is 100 pixels wide and 200 high, from the corner of the pane. */
const placed = async () => {
  tell.placed({ a: 100, b: 0, c: 0, d: 200, e: 0, f: 0 })
  await flushPromises()
}
async function open(pages: PicturePage[], more: { place?: SourcePlace; found?: string[] } = {}, tab: EditOwner = {}) {
  const workId = `W-${++number}`
  const pane = mount(WorkPicturesPane, { attachTo: document.body, props: { workId, title: 'Letters', pictures: picturesOfWork({ id: workId, pictures: pages })!, ...more }, global: { provide: { [detailEditOwnerKey as symbol]: tab } } })
  await flushPromises()
  await placed()
  return pane
}
const written = (tail: string) => asked.filter(({ method, path }) => method !== 'GET' && path.includes(tail))

describe('marked regions', () => {
  /** The server keeps a region as it comes. */
  const keeps = (pages: () => PicturePage[]) => {
    answer = ({ method, path, body }) => {
      if (method !== 'PUT' || !path.includes('/regions/')) return null
      const kept = { links: [], same: [], same_total: 0, ...body, id: path.split('/').at(-1)!, number: 1, revision: Number(body.revision ?? 0) + 1 } as unknown as PictureRegion
      return json({ pages: pages().map((one, at) => (at ? one : { ...one, regions: [kept] })) })
    }
  }

  it('keeps a drawn rectangle at once, and then asks for its comment', async () => {
    const pane = await open([page('A')])
    keeps(() => [page('A')])
    expect(pane.get('[data-picture-panel]').isVisible()).toBe(false)
    await press(pane, '[data-mark]')
    expect(tell.draws()).toBe(true)
    tell.pressed({ x: 60, y: 120 })
    tell.dragged({ x: 20, y: 40 })
    tell.released()
    await flushPromises()
    expect(written('/regions/')[0]!.body).toEqual({ shape: 'rect', points: [0.2, 0.2, 0.6, 0.6], color: '#ffcd45', name: '', comment: '', revision: null })
    expect(tell.draws()).toBe(false)
    const field = pane.get('[data-region-comment]')
    expect([document.activeElement, pane.get('[data-picture-panel]').isVisible()]).toEqual([field.element, true])
    await field.setValue('Two lists')
    await pane.get('.page-regions__form').trigger('submit')
    await flushPromises()
    expect(written('/regions/')[1]!.body).toMatchObject({ comment: 'Two lists', revision: 1 })
    expect(pane.get('[data-region]').text()).toBe('1Two lists')
  })

  it('marks with the keyboard, and Escape keeps nothing', async () => {
    const pane = await open([page('A')])
    keeps(() => [page('A')])
    const stage = pane.get('[data-picture-view]')
    stage.element.getBoundingClientRect = () => ({ left: 0, top: 0 }) as DOMRect
    Object.defineProperties(stage.element, { clientWidth: { value: 100 }, clientHeight: { value: 200 } })
    await press(pane, '[data-mark]')
    await stage.trigger('keydown', { key: 'ArrowDown' })
    await stage.trigger('keydown', { key: 'Escape' })
    expect(pane.find('[data-marking]').exists()).toBe(false)
    await press(pane, '[data-mark]')
    await stage.trigger('keydown', { key: 'ArrowRight' })
    expect(pane.get('.prks-sr-only[role="status"]').text()).toBe('30% from the left, 40% from the top, 40% wide, 20% high')
    await stage.trigger('keydown', { key: 'ArrowRight' })
    await stage.trigger('keydown', { key: 'ArrowDown', shiftKey: true })
    await stage.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    const [one] = written('/regions/')
    expect((one!.body.points as number[]).map((value) => value.toFixed(2))).toEqual(['0.40', '0.40', '0.80', '0.65'])
    expect(view.move).not.toHaveBeenCalled()
  })

  it('saves nothing for a click on the picture, and keeps the mark of the keyboard', async () => {
    const pane = await open([page('A')])
    keeps(() => [page('A')])
    await press(pane, '[data-mark]')
    const stage = pane.get('[data-picture-view]')
    await stage.trigger('keydown', { key: 'ArrowRight' })
    tell.pressed({ x: 60, y: 120 })
    tell.released()
    await flushPromises()
    expect(written('/regions/')).toEqual([])
    await stage.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(written('/regions/')).toHaveLength(1)
  })

  it('draws a long free shape without a growing wait, and keeps its outline', async () => {
    const pane = await open([page('A')])
    keeps(() => [page('A')])
    await press(pane, '[data-mark]')
    await pane.get('[data-marking] input[value="free"]').setValue(true)
    tell.pressed({ x: 0, y: 10 })
    for (let at = 1; at <= 3000; at++) {
      const turn = (2 * Math.PI * at) / 3000
      const far = at % 2 ? 48 : 40
      tell.dragged({ x: 50 + far * Math.cos(turn), y: 100 + 2 * far * Math.sin(turn) })
    }
    tell.released()
    await flushPromises()
    const points = written('/regions/')[0]!.body.points as number[]
    expect(points.length).toBeLessThanOrEqual(1000)
    expect([Math.min(...points) < 0.15, Math.max(...points) > 0.85]).toEqual([true, true])
  })

  it('keeps a mark that the server did not get, and sends the same one again', async () => {
    const pane = await open([page('A')])
    answer = ({ method }) => { if (method === 'PUT') throw new TypeError('offline'); return null }
    await press(pane, '[data-mark]')
    tell.pressed({ x: 10, y: 10 })
    tell.dragged({ x: 60, y: 60 })
    tell.released()
    await flushPromises()
    expect(pane.find('[data-region-draft]').exists()).toBe(true)
    keeps(() => [page('A')])
    await press(pane, '[data-region-retry]')
    const [first, second] = written('/regions/')
    expect(second!.path).toBe(first!.path)
    expect(pane.find('[data-region-comment]').exists()).toBe(true)
    expect(pane.find('[data-region-draft]').exists()).toBe(false)
  })

  it('asks for a mark that waits before it takes another one', async () => {
    const pane = await open([page('A'), page('B')])
    answer = ({ method }) => { if (method === 'PUT') throw new TypeError('offline'); return null }
    await press(pane, '[data-mark]')
    tell.pressed({ x: 10, y: 10 })
    tell.dragged({ x: 60, y: 60 })
    tell.released()
    await flushPromises()
    await pane.get('[data-picture-view]').trigger('keydown', { key: 'PageDown' })
    await flushPromises()
    await placed()
    expect(now(pane)).toBe('B')
    await press(pane, '[data-mark]')
    await placed()
    expect([now(pane), tell.draws(), pane.find('[data-region-draft]').exists()]).toEqual(['A', false, true])
    expect(document.activeElement).toBe(pane.get('[data-region-retry]').element)
  })

  it('keeps a new shape that the server did not get, or that somebody else was before', async () => {
    const pane = await open([page('A', { regions: [region('A', { comment: 'Old' })] })])
    answer = ({ method }) => { if (method === 'PUT') throw new TypeError('offline'); return null }
    await press(pane, '[data-region-edit]')
    await press(pane, '[data-region-again]')
    tell.pressed({ x: 10, y: 20 })
    tell.dragged({ x: 60, y: 120 })
    tell.released()
    await flushPromises()
    expect([pane.find('[data-region-draft]').exists(), pane.find('[data-region-shape]').exists()]).toEqual([true, false])
    const theirs = page('A', { regions: [region('A', { comment: 'Theirs', revision: 2 })] })
    answer = ({ method }) => (method === 'PUT' ? json({ error: 'The region changed.', code: 'REGION_CHANGED', pages: [theirs] }, 409) : null)
    await press(pane, '[data-region-retry]')
    expect(pane.get('[role="alert"]').text()).toContain('Somebody changed this mark')
    expect(pane.find('[data-region-draft]').exists()).toBe(true)
    keeps(() => [page('A')])
    await press(pane, '[data-region-retry]')
    expect(written('/regions/').at(-1)!.body).toMatchObject({ points: [0.1, 0.1, 0.6, 0.6], comment: 'Theirs', revision: 2 })
    expect([pane.find('[data-region-draft]').exists(), pane.find('[role="alert"]').exists()]).toEqual([false, false])
  })

  it('reads the lists of map places again also when a change got no answer', async () => {
    const again = vi.spyOn(prksQueryClient(), 'invalidateQueries')
    const reads = () => again.mock.calls.filter(([one]) => JSON.stringify((one as { queryKey?: unknown }).queryKey) === JSON.stringify(prksQueryKeys.mapPlaces.all())).length
    const pane = await open([page('A', { regions: [region('A')] }), page('B')])
    answer = ({ method }) => { if (method === 'PUT') throw new TypeError('offline'); return null }
    await press(pane, '[data-region-edit]')
    await pane.get('[data-region-comment]').setValue('Mine')
    await pane.get('.page-regions__form').trigger('submit')
    await flushPromises()
    expect(reads()).toBe(1)
    await press(pane, '[data-turn-left]')
    expect(reads()).toBe(2)
    again.mockRestore()
  })

  it('reads the lists of map places again when a map is deleted, in this tab or another one', () => {
    const again = vi.spyOn(prksQueryClient(), 'invalidateQueries')
    let tell = (_event: unknown) => {}
    registerMapPlaces({ prksSync: { subscribe: (listener: typeof tell) => { tell = listener; return () => {} } } } as unknown as Window)
    tell({ operation: 'DELETE_WORK' })
    tell({ acknowledged: {}, operation: 'SET_WORK_TAGS' })
    expect(again).not.toHaveBeenCalled()
    tell({ acknowledged: {}, operation: 'DELETE_WORK' })
    tell({ relayed: { acknowledged: {}, operation: 'DELETE_WORK' } })
    expect(again.mock.calls).toEqual(Array(2).fill([{ queryKey: prksQueryKeys.mapPlaces.all() }]))
    again.mockRestore()
  })

  it.each([['DELETE_WORK', 'work'], ['DELETE_PERSON', 'person'], ['DELETE_CONCEPT', 'concept'], ['DELETE_PROJECT', 'project']] as const)('leaves out the links to a deleted record: %s', async (operation, kind) => {
    let tell = (_event: unknown) => {}
    registerMapPlaces({ prksSync: { subscribe: (listener: typeof tell) => { tell = listener; return () => {} } } } as unknown as Window)
    const links = ['1', '2'].map((id) => ({ kind, id, title: `Record ${id}` }))
    const same = ['1', '2'].map((id) => ({ work_id: id, title: `Map ${id}`, page: 1, region_id: ID(id), name: 'Port', comment: '' }))
    const pane = await open([page('A', { regions: [region('A', { links, same })] })])
    expect(pane.text()).toContain('Record 1')
    expect(pane.text()).toContain('Map 1')
    tell({ relayed: { acknowledged: {}, operation, op: { entity_id: '1' } } })
    await flushPromises()
    expect(pane.text()).not.toContain('Record 1')
    expect(pane.text()).toContain('Record 2')
    expect([pane.text().includes('Map 1'), pane.text().includes('Map 2')]).toEqual([kind !== 'work', true])
    // A read from before the deletion answers only now.
    const late = () => putPages(`W-${number}`, [page('A', { regions: [region('A', { links, same })] })])
    late()
    await flushPromises()
    expect([pane.text().includes('Record 1'), pane.text().includes('Record 2')]).toEqual([false, true])
    recordsBroughtBack()
    late()
    await flushPromises()
    expect(pane.text()).toContain('Record 1')
  })

  it('reads the links of the open maps again after another page merged two records', async () => {
    const again = vi.spyOn(prksQueryClient(), 'invalidateQueries')
    let merged = () => {}
    registerMapPlaces({ prksOfflineOnMergeLearned: (listener: () => void) => { merged = listener } } as unknown as Window)
    const linked = (id: string) => page('A', { regions: [region('A', { links: [{ kind: 'person', id, title: `Person ${id}` }] })] })
    const pane = await open([linked('1')])
    answer = ({ method, path }) => (method === 'GET' && path.startsWith('/api/works/') ? json({ id: 'W-1', pictures: [linked('2')] }) : null)
    merged()
    await flushPromises()
    expect([pane.text().includes('Person 1'), pane.text().includes('Person 2')]).toEqual([false, true])
    expect(again).toHaveBeenCalledExactlyOnceWith({ queryKey: prksQueryKeys.mapPlaces.all() })
    again.mockRestore()
  })

  it('sends the old comment again when a save got no answer, because PRKS may have the new one', async () => {
    const pane = await open([page('A', { regions: [region('A', { comment: 'Old' })] })])
    const comment = () => pane.get('[data-region-comment]').element as HTMLTextAreaElement
    const submit = async () => { await pane.get('.page-regions__form').trigger('submit'); await flushPromises() }
    await press(pane, '[data-region-edit]')
    await pane.get('[data-region-comment]').setValue('Mine')
    const marked = vi.fn()
    vi.stubGlobal('prksOfflineMarkEntityChanged', marked)
    answer = ({ method }) => { if (method === 'PUT') throw new TypeError('offline'); return null }
    await submit()
    expect(marked).toHaveBeenCalledOnce()
    await pane.get('[data-region-comment]').setValue('Old')
    answer = ({ method }) => (method === 'PUT' ? json({ error: 'The region changed.', code: 'REGION_CHANGED', pages: [page('A', { regions: [region('A', { comment: 'Mine', revision: 2 })] })] }, 409) : null)
    await submit()
    expect([written('/regions/').length, comment().value]).toEqual([2, 'Old'])
    answer = () => null
    await submit()
    expect(written('/regions/').at(-1)!.body).toMatchObject({ comment: 'Old', revision: 2 })
  })

  it.each(['saved', 'refused'])('keeps the comment and the regions when a backup was restored before the answer of the save: %s', async (kind) => {
    const pane = await open([page('A', { regions: [region('A', { comment: 'In the backup' })] })])
    await press(pane, '[data-region-edit]')
    await pane.get('[data-region-comment]').setValue('Mine')
    let respond: (response: Response) => void = () => {}
    answer = ({ method }) => (method === 'PUT' ? new Promise<Response>((resolve) => { respond = resolve }) as never : null)
    await pane.get('.page-regions__form').trigger('submit')
    scope.tell('epoch')
    const pages = [page('A', { regions: [region('A', { comment: 'After the backup', revision: 2 })] })]
    respond(kind === 'saved' ? json({ pages }) : json({ error: 'The region changed.', code: 'REGION_CHANGED', pages }, 409))
    await flushPromises()
    expect((pane.get('[data-region-comment]').element as HTMLTextAreaElement).value).toBe('Mine')
    expect(pane.get('[role="alert"]').text()).toContain('could not save')
    expect(pane.text()).not.toContain('After the backup')
  })

  it('does not edit a region when its page is left during the save before it', async () => {
    const pane = await open([page('A', { regions: [region('A'), region('B', { number: 2 })] }), page('B')])
    const edits = pane.findAll('[data-region-edit]')
    await edits[0]!.trigger('click')
    await flushPromises()
    await pane.get('[data-region-comment]').setValue('Mine')
    let reply = (_: Response) => undefined as void
    answer = ({ method }) => (method === 'PUT' ? new Promise<Response>((resolve) => { reply = resolve }) as never : null)
    await pane.get('[data-region-edit]').trigger('click')
    await press(pane, '[data-page="B"]')
    reply(json({ pages: [page('A', { regions: [region('A', { comment: 'Mine', revision: 2 }), region('B', { number: 2 })] }), page('B')] }))
    await flushPromises()
    expect(pane.find('[data-region-comment]').exists()).toBe(false)
    await press(pane, '[data-page="A"]')
    expect([pane.find('[data-region-comment]').exists(), pane.get('.page-regions [aria-current]').attributes('data-region')]).toEqual([false, ID('A')])
    await press(pane, '[data-region-edit]')
    expect((pane.get('[data-region-comment]').element as HTMLTextAreaElement).value).toBe('Mine')
  })

  it('keeps the regions of the pages that an answer leaves out, and reads those that changed', async () => {
    const pages = [page('A', { regions: [region('A')] }), page('B', { regions: [region('B')] }), page('C', { regions: [region('C')] })]
    const pane = await open(pages)
    const shown = () => putPages(pane.props('workId'), []).map((one) => [one.asset_id, one.changed, one.regions.length])
    const without = (one: PicturePage) => ({ ...one, regions: null })
    const [first, , third] = pages as [PicturePage, PicturePage, PicturePage]
    const mine = page('A')
    answer = ({ path }) => (path.startsWith('/api/works/') ? json({}, 500) : null)
    putPages(pane.props('workId'), [mine, without(third)])
    expect([shown(), asked.some(({ path }) => path.startsWith('/api/works/'))]).toEqual([[['A', mine.changed, 0], ['C', third.changed, 1]], false])
    const theirs = page('C')
    const last = page('A')
    let reply = (_: Response) => undefined as void
    answer = ({ path }) => (path.startsWith('/api/works/') ? new Promise<Response>((resolve) => { reply = resolve }) as never : null)
    putPages(pane.props('workId'), [last, without(theirs)])
    expect(shown()).toEqual([['A', last.changed, 0], ['C', third.changed, 1]])
    await flushPromises()
    reply(json({ pictures: [last, theirs] }))
    await flushPromises()
    expect(shown()).toEqual([['A', last.changed, 0], ['C', theirs.changed, 0]])
    expect(first.regions).toHaveLength(1)
  })

  it('takes regions from an answer that comes after a later one, and no other part of it', async () => {
    const [first, second] = [page('A'), page('B')]
    const pane = await open([first, second])
    const mine = page('A', { regions: [region('A', { comment: 'Mine' })], turn: 90 })
    const gone = page('C')
    const other = page('B', { regions: [region('B')] })
    answer = ({ path }) => (path.startsWith('/api/works/') ? json({}, 500) : null)
    putPages(pane.props('workId'), [{ ...first, changed: mine.changed, regions: null }, other])
    const held = putPages(pane.props('workId'), [mine, { ...second, regions: null }, gone])
    expect(held.map((one) => [one.asset_id, one.turn, one.changed, one.regions.map(({ comment }) => comment)]))
      .toEqual([['A', 0, mine.changed, ['Mine']], ['B', 0, other.changed, ['']]])
    await flushPromises()
  })

  it('does not replace what another member wrote', async () => {
    const pane = await open([page('A', { regions: [region('A', { comment: 'Old' })] })])
    await press(pane, '[data-region-edit]')
    await pane.get('[data-region-comment]').setValue('Mine')
    answer = ({ method }) => (method === 'PUT' ? json({ error: 'The region changed.', code: 'REGION_CHANGED', pages: [page('A', { regions: [region('A', { comment: 'Theirs', color: '#93c5fd', revision: 2 })] })] }, 409) : null)
    await pane.get('.page-regions__form').trigger('submit')
    await flushPromises()
    expect(pane.get('[role="alert"]').text()).toContain('Somebody changed this mark')
    expect((pane.get('[data-region-comment]').element as HTMLTextAreaElement).value).toBe('Mine')
    answer = () => null
    await pane.get('.page-regions__form').trigger('submit')
    await flushPromises()
    expect(written('/regions/').at(-1)!.body).toMatchObject({ comment: 'Mine', color: '#93c5fd', revision: 2 })
  })

  it('keeps the typed comment when its page or its region is deleted, until the user discards it', async () => {
    const pages = [page('A', { regions: [region('A'), region('B', { number: 2 })] }), page('B', { regions: [region('C')] })]
    const pane = await open(pages)
    const leaves = () => [...pane.findAll('[data-region-orphan] blockquote')].map((one) => one.text())
    await press(pane, '[data-region-edit]')
    await pane.get('[data-region-comment]').setValue('Of a region')
    putPages(`W-${number}`, [page('A', { regions: [region('B', { number: 2 })] }), pages[1]!])
    await flushPromises()
    expect([leaves(), pane.find('[data-region-comment]').exists()]).toEqual([['Of a region'], false])
    await press(pane, '[data-region-edit]')
    await pane.get('[data-region-comment]').setValue('Of a page')
    await press(pane, '[data-panel]')
    putPages(`W-${number}`, [page('B', { regions: [region('C')] })])
    await flushPromises()
    expect([now(pane), leaves(), pane.get('[data-panel]').attributes('aria-expanded')]).toEqual(['B', ['Of a region', 'Of a page'], 'true'])
    await press(pane, '[data-region-orphan] button')
    expect(leaves()).toEqual(['Of a page'])
  })

  it('tells that a mark is gone with its page', async () => {
    const pane = await open([page('A'), page('B')])
    answer = ({ method }) => { if (method === 'PUT') throw new TypeError('offline'); return null }
    await press(pane, '[data-mark]')
    tell.pressed({ x: 10, y: 10 })
    tell.dragged({ x: 60, y: 60 })
    tell.released()
    await flushPromises()
    putPages(`W-${number}`, [page('B')])
    await flushPromises()
    expect([pane.get('[role="alert"]').text(), pane.find('[data-region-retry]').exists()]).toEqual(['The page is deleted, and the mark that was not saved is gone with it.', false])
  })

  it('deletes a region when the user confirms', async () => {
    const confirm = vi.fn(async () => true)
    vi.stubGlobal('prksConfirmDestructive', confirm)
    const pane = await open([page('A', { regions: [region('A', { revision: 3 })] })])
    answer = ({ method }) => (method === 'DELETE' ? json({ pages: [page('A')] }) : null)
    await press(pane, '[data-region-delete]')
    expect(written('/regions/')).toEqual([expect.objectContaining({ method: 'DELETE', query: 'revision=3' })])
    expect([confirm.mock.calls.length, pane.find('[data-region]').exists()]).toEqual([1, false])
  })

  it('leaves the focus alone when another page is open before the region is deleted', async () => {
    vi.stubGlobal('prksConfirmDestructive', async () => true)
    const pane = await open([page('A', { regions: [region('A')] }), page('B', { regions: [region('B')] })])
    let reply = (_: Response) => undefined as void
    answer = ({ method }) => (method === 'DELETE' ? new Promise<Response>((resolve) => { reply = resolve }) as never : null)
    await press(pane, '[data-region-delete]')
    await press(pane, '[data-page="B"]')
    const write = pane.get<HTMLElement>('[data-write]').element
    write.focus()
    reply(json({ pages: [page('A'), page('B', { regions: [region('B')] })] }))
    await flushPromises()
    expect(document.activeElement).toBe(write)
  })

  it('selects the smaller of two regions under a click, and opens one from the list', async () => {
    const pane = await open([page('A', { regions: [region('A', { points: [0, 0, 1, 1] }), region('B', { number: 2, comment: 'Seal' })] })])
    tell.clicked({ x: 20, y: 40 })
    await flushPromises()
    expect(pane.get('[aria-current="true"]').attributes('data-region')).toBe(ID('B'))
    expect(view.show).not.toHaveBeenCalled()
    await press(pane, `[data-region="${ID('A')}"]`)
    expect(view.show).toHaveBeenLastCalledWith({ left: 0, top: 0, right: 1, bottom: 1 })
  })

  it('opens the region of a link on the page where it is now, and tells one that is gone', async () => {
    const say = vi.fn()
    vi.stubGlobal('prksAlertMessage', say)
    const pages = [page('A'), page('B', { regions: [region('B')] })]
    const pane = await open(pages, { place: { kind: 'page', page: 1, region: ID('B') } })
    await vi.waitFor(() => { expect(view.show).toHaveBeenCalledOnce() })
    expect([now(pane), say.mock.calls.length]).toEqual(['B', 0])
    const other = await open([page('A'), page('B')], { place: { kind: 'page', page: 2, region: ID('C') } })
    expect(now(other)).toBe('B')
    expect(say).toHaveBeenCalledWith('Somebody deleted the mark. PRKS opened its page.', 'region on page 2 is not in this file')
  })

  it('waits for the picture of the page before it shows the region of a link', async () => {
    const pane = await open([page('A'), page('B', { turn: 90, regions: [region('B')] })])
    let reply = (_: Response) => undefined as void
    answer = ({ path }) => (path === '/api/assets/B/picture' ? new Promise<Response>((resolve) => { reply = resolve }) as never : null)
    await press(pane, '[data-page="B"]')
    await press(pane, '[data-region]')
    await placed()
    await new Promise(requestAnimationFrame)
    expect([view.show.mock.calls.length, pane.find('[data-region-shape]').exists()]).toEqual([0, false])
    reply(json({ width: 1800, height: 2400, tile: 512, tile_height: 512, scales: [1, 2, 4, 8], frames: 1, place: 'none', has_copy: false }))
    await flushPromises()
    await placed()
    await new Promise(requestAnimationFrame)
    expect(view.show).toHaveBeenCalledTimes(1)
  })

  it('keeps the page as it is when another page opens before that of the region came', async () => {
    const pane = await open([page('A'), page('B', { regions: [region('B')] }), page('C')])
    answer = ({ path }) => (path === '/api/assets/B/picture' ? new Promise<Response>(() => undefined) as never : null)
    await press(pane, '[data-page="B"]')
    await press(pane, '[data-region]')
    await press(pane, '[data-page="C"]')
    await placed()
    await new Promise(requestAnimationFrame)
    expect([now(pane), view.show.mock.calls.length]).toEqual(['C', 0])
  })

  it('does not replace a comment that another pane saved during a new shape', async () => {
    const pane = await open([page('A', { regions: [region('A', { comment: 'Old' })] })])
    await press(pane, '[data-region-edit]')
    let reply = (_: Response) => undefined as void
    answer = ({ method }) => (method === 'PUT' ? new Promise<Response>((resolve) => { reply = resolve }) as never : null)
    await press(pane, '[data-region-again]')
    tell.pressed({ x: 10, y: 20 })
    tell.dragged({ x: 60, y: 120 })
    tell.released()
    await flushPromises()
    const mine = json({ pages: [page('A', { regions: [region('A', { comment: 'Old', revision: 2 })] })] })
    putPages(pane.props('workId'), [page('A', { regions: [region('A', { comment: 'Theirs', revision: 3 })] })])
    reply(mine)
    await flushPromises()
    await pane.get('[data-region-comment]').setValue('Mine')
    await pane.get('.page-regions__form').trigger('submit')
    expect(written('/regions/').at(-1)!.body).toMatchObject({ comment: 'Mine', revision: 2 })
  })

  it('gives a Reader the regions without a change', async () => {
    readOnly.value = true
    const pane = await open([page('A', { regions: [region('A', { comment: 'Seal' })], transcription_revision: 0 })])
    expect(pane.get('[data-region]').text()).toBe('1Seal')
    expect(pane.find('[data-mark], [data-write], [data-region-edit], [data-transcribe]').exists()).toBe(false)
  })
})

describe('places on a map', () => {
  const point = (letter: string, x: number, y: number, over: Partial<PictureRegion> = {}) =>
    region(letter, { shape: 'point', points: [x, y], name: `Place ${letter}`, ...over })
  const pins = (pane: Pane) => pane.findAll('[data-map-pin] text').map((one) => one.text())
  const picks = (label: string) => vi.fn((options: { items: () => { id: string; label: string; kind: string; pickType: string }[]; onPick: (id: string, type: string) => void }) => {
    const one = options.items().find((item) => item.label === label)!
    options.onPick(one.id, one.pickType)
  })

  it('sets a pin with a click, and asks for the name', async () => {
    const pane = await open([page('A')])
    answer = ({ method, path, body }) => (method === 'PUT' && path.includes('/regions/')
      ? json({ pages: [page('A', { regions: [{ ...point('A', 0, 0), ...body, id: path.split('/').at(-1)!, revision: Number(body.revision ?? 0) + 1 } as PictureRegion] })] }) : null)
    await press(pane, '[data-add-place]')
    tell.pressed({ x: 25, y: 100 })
    tell.released()
    await flushPromises()
    expect(written('/regions/')[0]!.body).toMatchObject({ shape: 'point', points: [0.25, 0.5], name: 'New place', revision: null })
    const name = pane.get('[data-place-name]')
    expect([document.activeElement === name.element, (name.element as HTMLInputElement).selectionEnd]).toEqual([true, 9])
    await name.setValue(' ')
    await pane.get('.page-regions__form').trigger('submit')
    await flushPromises()
    expect([written('/regions/').length, pane.get('[role="alert"]').text()]).toEqual([1, 'A place needs a name.'])
    await name.setValue('Customs Tower')
    await pane.get('.page-regions__form').trigger('submit')
    await flushPromises()
    expect(written('/regions/')[1]!.body).toMatchObject({ name: 'Customs Tower', shape: 'point', revision: 1 })
    expect(pane.findAll('[data-regions-heading]').map((one) => one.text())).toEqual(['Places on this map'])
    expect(pane.get('[data-region]').attributes('aria-label')).toBe('Place 1, Customs Tower')
  })

  it('begins again with the keys when the user takes another shape', async () => {
    const pane = await open([page('A')])
    await press(pane, '[data-add-place]')
    const stage = pane.get('[data-picture-view]')
    await stage.trigger('keydown', { key: 'ArrowRight' })
    expect(pane.find('[data-region-draft] circle').exists()).toBe(true)
    await pane.get('[data-marking] input[value="rect"]').setValue(true)
    expect(pane.find('[data-region-draft]').exists()).toBe(false)
    await stage.trigger('keydown', { key: 'ArrowRight' })
    await stage.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(written('/regions/')[0]!.body.shape).toBe('rect')
  })

  it('names the first of the same places, and the rest when the user asks', async () => {
    const other = (at: number) => ({ region_id: `RG-${at}`, name: `Quay ${at}`, work_id: `W-${at}`, title: 'The Bay', page: 1 })
    answer = ({ path, query }) => (path === '/api/map-places' ? (new URLSearchParams(query).get('offset') === '2'
      ? json({ places: [{ ...other(3), comment: '' }], total: 4 }) : json({ places: [{ ...other(4), comment: '' }], total: 4 })) : null)
    const pane = await open([page('A', { regions: [point('A', 0.2, 0.2, { same: [other(1), other(2)], same_total: 4 })] })])
    const names = () => pane.findAll('[data-place-other]').map((one) => one.text())
    expect([names().length, pane.get('[data-places-more]').text()]).toEqual([2, 'Show 2 more maps'])
    await press(pane, '[data-places-more]')
    expect(new URLSearchParams(asked.at(-1)!.query).get('kind')).toBe('place')
    expect(pane.get('[data-places-more]').text()).toBe('Show 1 more map')
    await press(pane, '[data-places-more]')
    expect(names()).toEqual([1, 2, 3, 4].map((at) => `Also on The Bay: Quay ${at}`))
    expect(pane.find('[data-places-more]').exists()).toBe(false)
  })

  it('shows the links that a join brought when its answer got lost', async () => {
    const other = { region_id: ID('B'), name: 'Place B', comment: '', work_id: 'W-B', title: 'The Bay', page: 2, number: 3 }
    const marked = vi.fn()
    vi.stubGlobal('prksOfflineMarkEntityChanged', marked)
    const joined = () => page('A', { regions: [point('A', 0.2, 0.2, { revision: 2, same: [other], links: [{ kind: 'person', id: 'P-1', title: 'Ana' }] })] })
    let down = true
    let tellState = (_: string) => {}
    vi.stubGlobal('prksOfflineRuntimeSubscribe', (run: typeof tellState) => { tellState = run; return () => {} })
    vi.stubGlobal('prksOpenResearchPicker', picks('Place B'))
    answer = ({ method, path }) => {
      if (path === '/api/map-places') return json({ places: [other], total: 1 })
      if (method === 'PUT' || (down && path.startsWith('/api/works/'))) throw new TypeError('offline')
      return path.startsWith('/api/works/') ? json({ pictures: [joined()] }) : null
    }
    const pane = await open([page('A', { regions: [point('A', 0.2, 0.2)] })])
    await press(pane, '[data-region]')
    await press(pane, '[data-place-same]')
    expect(pane.find('[data-place-other]').exists()).toBe(false)
    down = false
    tellState('offline')
    tellState('online')
    await flushPromises()
    expect([pane.find('[data-place-other]').exists(), pane.get('[data-place-target]').text()]).toEqual([true, 'Ana'])
    expect(marked).toHaveBeenCalledWith('work', 'W-B', { refill: true })
  })

  it('sets and moves a pin with the keyboard', async () => {
    const pane = await open([page('A', { regions: [point('A', 0.5, 0.5, { revision: 3 })] })])
    const stage = pane.get('[data-picture-view]')
    await press(pane, '[data-region-edit]')
    await press(pane, '[data-region-again]')
    await stage.trigger('keydown', { key: 'ArrowRight' })
    await stage.trigger('keydown', { key: 'ArrowDown', shiftKey: true })
    expect(pane.get('.prks-sr-only[role="status"]').text()).toBe('60% from the left, 55% from the top')
    await stage.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(written('/regions/')[0]!.body).toMatchObject({ shape: 'point', points: [0.6, 0.55], name: 'Place A', revision: 3 })
  })

  it('shows close places as one pin, which a click parts, and reaches each of those that stay together', async () => {
    const regions = [point('A', 0.2, 0.2), point('B', 0.25, 0.2, { number: 2 }), point('C', 0.25, 0.2, { number: 3 }), point('D', 0.9, 0.9, { number: 4 })]
    const pane = await open([page('A', { regions })])
    tell.zoomed(1)
    await flushPromises()
    expect(pins(pane)).toEqual(['1 · 2 · 3', '4'])
    tell.clicked({ x: 20, y: 30 })
    await flushPromises()
    expect([view.show.mock.lastCall, pane.find('[aria-current="true"][data-region]').exists()]).toEqual([[{ left: 0.2, top: 0.2, right: 0.25, bottom: 0.2 }], false])
    tell.placed({ a: 800, b: 0, c: 0, d: 1600, e: 0, f: 0 })
    tell.zoomed(8)
    await flushPromises()
    expect(pins(pane)).toEqual(['1', '2 · 3', '4'])
    const chosen = []
    for (let click = 0; click < 3; click++) {
      tell.clicked({ x: 200, y: 310 })
      await flushPromises()
      chosen.push(pane.get('[data-region][aria-current="true"]').text())
    }
    expect(chosen).toEqual(['2Place B', '3Place C', '2Place B'])
  })

  it('links records, and takes a link away', async () => {
    const letter = { kind: 'work', id: 'W-L', title: 'Letter' } as const
    let links: PictureRegion['links'] = []
    const now = () => json({ pages: [page('A', { regions: [point('A', 0.2, 0.2, { links })] })] })
    answer = ({ method, path }) => {
      if (!path.includes('/links/')) return null
      links = method === 'PUT' ? [letter] : []
      return now()
    }
    vi.stubGlobal('prksOfflineWorksBrowseFetch', async () => ({ value: [{ id: 'W-L', title: 'Letter' }] }))
    vi.stubGlobal('prksOpenResearchPicker', picks('Letter'))
    const pane = await open([page('A', { regions: [point('A', 0.2, 0.2)] })])
    expect(pane.find('[data-place-link]').exists()).toBe(false)
    await press(pane, '[data-region]')
    await press(pane, '[data-place-link]')
    await vi.waitFor(() => { expect(written('/links/').map(({ method, path }) => [method, path])).toEqual([['PUT', `/api/assets/A/regions/${ID('A')}/links/work/W-L`]]) })
    await flushPromises()
    expect([pane.get('[data-place-target]').text(), pane.get('[data-place-target]').attributes('href')]).toEqual(['Letter', '#/works/W-L'])
    await press(pane, '[data-place-unlink]')
    expect([written('/links/')[1]!.method, pane.find('[data-place-target]').exists()]).toEqual(['DELETE', false])
  })

  it('offers also the places that the server sends in a second part', async () => {
    const place = (id: string) => ({ region_id: ID(id), name: `Place ${id}`, comment: '', work_id: 'W-B', title: 'The Bay', page: 2, number: 3 })
    answer = ({ path, query }) => path === '/api/map-places' ? json({ places: query === 'offset=2' ? [place('D')] : [place('B'), place('C')], total: 3 }) : null
    const picker = picks('Place D')
    vi.stubGlobal('prksOpenResearchPicker', picker)
    const pane = await open([page('A', { regions: [point('A', 0.2, 0.2)] })])
    await press(pane, '[data-region]')
    await press(pane, '[data-place-same]')
    expect(picker.mock.calls[0]![0].items().map(({ label }) => label)).toEqual(['Place B', 'Place C', 'Place D'])
  })

  it('says that two places are the same one, the equal name first', async () => {
    const other = { region_id: ID('B'), name: 'place a', comment: '', work_id: 'W-B', title: 'The Bay', page: 2, number: 3 }
    const far = { ...other, region_id: ID('C'), name: 'Harbour', title: 'Old map' }
    answer = ({ method, path }) => (path === '/api/map-places' ? json({ places: [far, { ...far, region_id: ID('A') }, other], total: 3 })
      : method === 'PUT' ? json({ pages: [page('A', { regions: [point('A', 0.2, 0.2, { same: [other] })] })] }) : null)
    const picker = picks('place a')
    vi.stubGlobal('prksOpenResearchPicker', picker)
    const pane = await open([page('A', { regions: [point('A', 0.2, 0.2)] })])
    await press(pane, '[data-region]')
    await press(pane, '[data-place-same]')
    expect(picker.mock.calls[0]![0].items().map(({ label, kind }) => [label, kind])).toEqual([['place a', 'The Bay · page 2, place 3'], ['Harbour', 'Old map · page 2, place 3']])
    expect(written('/same')[0]!.body).toEqual({ region_id: ID('B') })
    const link = pane.get('[data-place-other]')
    expect([link.text(), link.attributes('href'), link.attributes('data-prks-place')]).toEqual(['Also on The Bay: place a', '#/works/W-B', `page=2&region=${ID('B')}`])
    await press(pane, '[data-place-part]')
    expect(written('/same')[1]!.body).toEqual({ region_id: null })
  })

  it('links the place that was chosen, also after the pane went to another page', async () => {
    let choose = (_: unknown) => {}
    vi.stubGlobal('prksOfflineWorksBrowseFetch', () => new Promise((resolve) => { choose = resolve }))
    vi.stubGlobal('prksOpenResearchPicker', picks('Letter'))
    const pane = await open([page('A', { regions: [point('A', 0.2, 0.2)] }), page('B')])
    await press(pane, '[data-region]')
    await press(pane, '[data-place-link]')
    await press(pane, '[data-page="B"]')
    choose({ value: [{ id: 'W-L', title: 'Letter' }] })
    await vi.waitFor(() => { expect(written('/links/').map(({ path }) => path)).toEqual([`/api/assets/A/regions/${ID('A')}/links/work/W-L`]) })
  })

  it('opens no list to choose from after the map was closed', async () => {
    let choose = (_: unknown) => {}
    let read = (_: Response) => {}
    const picker = picks('Letter')
    vi.stubGlobal('prksOfflineWorksBrowseFetch', () => new Promise((resolve) => { choose = resolve }))
    vi.stubGlobal('prksOpenResearchPicker', picker)
    vi.stubGlobal('prksAlertMessage', picker)
    for (const which of ['[data-place-link]', '[data-place-same]']) {
      const pane = await open([page('A', { regions: [point('A', 0.2, 0.2)] })])
      const { fetch } = globalThis
      if (which === '[data-place-same]') vi.stubGlobal('fetch', () => new Promise((resolve) => { read = resolve }))
      await press(pane, '[data-region]')
      await press(pane, which)
      pane.unmount()
      vi.stubGlobal('fetch', fetch)
      choose({ value: [{ id: 'W-L', title: 'Letter' }] })
      read(json({ places: [] }))
      await new Promise((resolve) => { setTimeout(resolve, 20) })
    }
    expect(picker).not.toHaveBeenCalled()
  })

  it('shows a change of a place on the other maps that are open too', async () => {
    const marked = vi.fn()
    vi.stubGlobal('prksOfflineMarkEntityChanged', marked)
    const bay = await open([page('B', { regions: [point('B', 0.2, 0.2)] })])
    const there = { region_id: ID('B'), name: 'place b', comment: '', work_id: bay.props().workId, title: 'The Bay', page: 1 }
    const ana = { kind: 'person', id: 'P-1', title: 'Ana' } as const
    answer = ({ method, path }) => (method === 'DELETE' ? json({ pages: [page('A', { regions: [point('A', 0.2, 0.2, { same: [there] })] })] })
      : path === `/api/works/${there.work_id}` ? json({ pictures: [page('B', { regions: [point('B', 0.2, 0.2, { name: 'Renamed' })] })] }) : null)
    const sea = await open([page('A', { regions: [point('A', 0.2, 0.2, { same: [there], links: [ana] })] })])
    await press(sea, '[data-region]')
    await press(sea, '[data-place-unlink]')
    await vi.waitFor(() => { expect(bay.text()).toContain('Renamed') })
    expect(marked).toHaveBeenCalledWith('work', there.work_id, { refill: true })
  })

  it('tells a map that the place does not name among the first ones', async () => {
    const marked = vi.fn()
    vi.stubGlobal('prksOfflineMarkEntityChanged', marked)
    const there = (id: string) => ({ region_id: ID(id), name: 'place', comment: '', work_id: `W-${id}`, title: 'The Bay', page: 1, number: 1 })
    const shared = { same: [there('B')], same_total: 2 }
    answer = ({ method, path }) => (path === '/api/map-places' ? json({ places: [there('C')], total: 2 })
      : method === 'PUT' ? json({ pages: [page('A', { regions: [point('A', 0.2, 0.2)] })] }) : null)
    const pane = await open([page('A', { regions: [point('A', 0.2, 0.2, shared)] })])
    await press(pane, '[data-region]')
    await press(pane, '[data-place-part]')
    await vi.waitFor(() => { expect(marked.mock.calls.map(([, id]) => id)).toEqual(expect.arrayContaining(['W-B', 'W-C'])) })
  })

  it('shows a change of a place on another page of the same file', async () => {
    const workId = `W-${number + 1}`
    const there = { region_id: ID('B'), name: 'place b', comment: '', work_id: workId, title: 'The Bay', page: 2 }
    const pages = [page('A', { regions: [point('A', 0.2, 0.2, { same: [there], links: [{ kind: 'person', id: 'P-1', title: 'Ana' }] })] }), page('B', { regions: [point('B', 0.2, 0.2)] })]
    const mine = page('A', { regions: [point('A', 0.2, 0.2, { same: [there] })] })
    answer = ({ method, path }) => (method === 'DELETE' ? json({ pages: [mine, { ...pages[1]!, regions: null }] })
      : path === `/api/works/${workId}` ? json({ pictures: [mine, { ...pages[1]!, regions: [point('B', 0.2, 0.2, { name: 'Renamed' })] }] }) : null)
    const pane = await open(pages)
    await press(pane, '[data-region]')
    await press(pane, '[data-place-unlink]')
    await press(pane, '[data-page="B"]')
    await vi.waitFor(() => { expect(pane.get('.page-regions').text()).toContain('Renamed') })
  })

  it('gives a Reader the places and their links without a change', async () => {
    readOnly.value = true
    const pane = await open([page('A', { regions: [point('A', 0.2, 0.2, { links: [{ kind: 'person', id: 'P-1', title: 'Ana' }] })] })])
    await press(pane, '[data-region]')
    expect(pane.get('[data-place-target]').attributes('href')).toBe('#/people/P-1')
    expect(pane.findAll('[data-prks-edit], [data-add-place]')).toHaveLength(0)
  })

  it('shows on the page of a record which maps have it', async () => {
    answer = ({ path }) => (path === '/api/map-places' ? json({ places: [{ region_id: ID('B'), name: 'Customs Tower', comment: 'Lists', work_id: 'W-B', title: 'The Bay', page: 2 }], total: 1 }) : null)
    let tellState = (_: string) => {}
    vi.stubGlobal('prksOfflineRuntimeSubscribe', (run: typeof tellState) => { tellState = run; return () => {} })
    const section = mount(OnMapsSection, { props: { kind: 'person', id: 'P-1' } })
    await vi.waitFor(() => { expect(section.find('a').exists()).toBe(true) })
    expect(asked[0]!.query).toBe('kind=person&id=P-1&limit=100&offset=0')
    expect([section.get('a').text(), section.get('a').attributes('data-prks-place')]).toEqual(['Customs TowerThe Bay, page 2Lists', `page=2&region=${ID('B')}`])
    tellState('offline')
    await flushPromises()
    expect(section.find('a').exists()).toBe(false)
  })

  it('shows more places of a record when the user asks, and none of another record', async () => {
    answer = ({ path, query }) => {
      if (path !== '/api/map-places') return null
      const { id, offset } = Object.fromEntries(new URLSearchParams(query)) as { id: string; offset: string }
      return json({ total: 130, places: Array.from({ length: Math.min(100, 130 - Number(offset)) }, (_, at) => ({
        region_id: `RG-${Number(offset) + at}`, name: `${id} ${at}`, comment: '', work_id: 'W-B', title: 'The Bay', page: 1,
      })) })
    }
    const section = mount(OnMapsSection, { props: { kind: 'person', id: 'P-1' } })
    await vi.waitFor(() => { expect(section.findAll('a')).toHaveLength(100) })
    expect(section.text()).toContain('130')
    await section.get('button').trigger('click')
    expect(section.findAll('a')).toHaveLength(100)
    await vi.waitFor(() => { expect(section.findAll('a')).toHaveLength(130) })
    expect(section.find('button').exists()).toBe(false)
    await section.setProps({ id: 'P-2' })
    expect(section.findAll('a')).toHaveLength(0)
    await vi.waitFor(() => { expect(section.findAll('a')).toHaveLength(100) })
  })

  it('says when it cannot read the maps of a record, keeps what it has, and reads again', async () => {
    let down = true
    answer = ({ path, query }) => {
      if (path !== '/api/map-places') return null
      if (down) return json({ error: 'No' }, 500)
      const from = Number(new URLSearchParams(query).get('offset'))
      return json({ total: 101, places: Array.from({ length: from ? 1 : 100 }, (_, at) => ({ region_id: `RG-${from + at}`, name: `Port ${from + at}`, comment: '', work_id: 'W-B', title: 'The Bay', page: 1 })) })
    }
    const section = mount(OnMapsSection, { props: { kind: 'person', id: 'P-9' } })
    await vi.waitFor(() => { expect(section.text()).toContain('could not get the places') })
    down = false
    await section.get('[data-on-maps-retry]').trigger('click')
    await vi.waitFor(() => { expect(section.findAll('a')).toHaveLength(100) })
    down = true
    await section.get('.on-maps__more').trigger('click')
    await vi.waitFor(() => { expect(section.text()).toContain('could not get the places') })
    expect(section.findAll('a')).toHaveLength(100)
    down = false
    await section.get('[data-on-maps-retry]').trigger('click')
    await vi.waitFor(() => { expect(section.findAll('a')).toHaveLength(101) })
  })

  it('names the new page of a place after its map was arranged', async () => {
    let number = 1
    answer = ({ path, method }) => {
      if (path === '/api/map-places') return json({ places: [{ region_id: ID('A'), name: 'Tower', comment: '', work_id: 'W-B', title: 'The Bay', page: number }], total: 1 })
      if (method !== 'PUT') return null
      number = 2
      return json({ pages: [page('B'), page('A')] })
    }
    const section = mount(OnMapsSection, { props: { kind: 'person', id: 'P-1' } })
    await vi.waitFor(() => { expect(section.text()).toContain('page 1') })
    await choose(await open([page('A'), page('B')]), 'later')
    await vi.waitFor(() => { expect(section.text()).toContain('page 2') })
  })

  it('opens a map at the place that the search found', () => {
    const pages = [page('A'), page('B', { regions: [point('A', 0, 0), point('B', 0, 0, { name: 'Šibenik' })] })]
    expect([foundRegion(pages, { texts: ['sibenik tower', 'sibenik'] }), foundRegion(pages, { texts: ['Zadar'] })]).toEqual([{ kind: 'page', page: 2, region: ID('B') }, null])
    expect(foundRegion(pages, { texts: ['sibenik'], region: ID('A') })).toEqual({ kind: 'page', page: 2, region: ID('A') })
  })
})

it('keeps a page that an answer without its regions brought, when an older answer comes late', () => {
  const [first, second] = [page('A', { changed: 100 }), page('B', { changed: 90 })]
  putPages('W-late', [first, second])
  putPages('W-late', [first, second, { ...page('C', { changed: 200 }), regions: null }])
  expect(putPages('W-late', [first, second]).map((one) => one.asset_id)).toEqual(['A', 'B', 'C'])
})

describe('the transcription', () => {
  it('shows the text of a restored backup, although it has no newer revision', async () => {
    const shown = (pane: Awaited<ReturnType<typeof open>>) => pane.find('[data-transcription]').exists() ? pane.get('[data-transcription]').text() : ''
    answer = ({ path }) => (path.endsWith('/transcriptions') ? texts(['A', 'After the backup', 2]) : null)
    const pane = await open([page('A', { transcription_revision: 2 })])
    await press(pane, '[data-transcribe]')
    await pane.get('textarea').setValue('My draft')
    let late: (response: Response) => void = () => {}
    answer = ({ path }) => (path.endsWith('/transcriptions') ? new Promise<Response>((resolve) => { late = resolve }) as never : null)
    scope.tell('epoch')
    await flushPromises()
    const overtaken = late
    scope.tell('epoch')
    answer = ({ path }) => (path.endsWith('/transcriptions') ? texts(['A', 'In the backup', 2]) : null)
    overtaken(texts(['A', 'After the backup', 2]))
    await flushPromises()
    expect(pane.get<HTMLTextAreaElement>('textarea').element.value).toBe('My draft')
    vi.stubGlobal('prksConfirmUnsavedRouteLeave', async () => true)
    await pane.findAll('.page-text__form button').at(-1)!.trigger('click')
    await flushPromises()
    expect(shown(pane)).toBe('In the backup')
  })

  it.each([
    ['saved', () => json({ pages: [page('A', { transcription_revision: 3 })] })],
    ['refused', () => json({ error: 'changed', code: 'TRANSCRIPTION_CHANGED', text: 'Theirs', revision: 4, pages: [page('A', { transcription_revision: 4 })] }, 409)],
  ])('keeps the draft when a backup was restored before the answer of its save: %s', async (_name, reply) => {
    answer = ({ path }) => (path.endsWith('/transcriptions') ? texts(['A', 'After the backup', 2]) : null)
    const pane = await open([page('A', { transcription_revision: 2 })])
    await press(pane, '[data-transcribe]')
    await field(pane).setValue('My draft')
    let respond: (response: Response) => void = () => {}
    answer = ({ path }) => (path.endsWith('/transcription') ? new Promise<Response>((resolve) => { respond = resolve }) as never
      : path.endsWith('/transcriptions') ? texts(['A', 'In the backup', 2]) : null)
    await pane.get('.page-text form').trigger('submit')
    scope.tell('epoch')
    await flushPromises()
    respond(reply())
    await flushPromises()
    expect([(field(pane).element as HTMLTextAreaElement).value, pane.find('[data-transcription-clash]').exists()]).toEqual(['My draft', false])
    expect(pane.get('.page-text [role="alert"]').text()).not.toBe('')
    vi.stubGlobal('prksConfirmUnsavedRouteLeave', async () => true)
    await pane.findAll('.page-text__form button').at(-1)!.trigger('click')
    await flushPromises()
    expect(pane.get('[data-transcription]').text()).toBe('In the backup')
  })

  const texts = (...rows: [string, string, number][]) => json({ transcriptions: rows.map(([asset_id, text, revision]) => ({ asset_id, text, revision })) })
  const field = (pane: Pane) => pane.get('.page-text textarea')

  it('is typed beside the picture, and waits while other pages are open', async () => {
    const pane = await open([page('A'), page('B')])
    await press(pane, '[data-write]')
    await field(pane).setValue('Dear Sir')
    await press(pane, '[data-page="B"]')
    expect(pane.find('.page-text textarea').exists()).toBe(false)
    await press(pane, '[data-page="A"]')
    expect((field(pane).element as HTMLTextAreaElement).value).toBe('Dear Sir')
    answer = ({ path }) => (path.endsWith('/transcription') ? json({ pages: [page('A', { transcription_revision: 1 }), page('B')] }) : null)
    await pane.get('.page-text form').trigger('submit')
    await flushPromises()
    expect(written('/transcription')[0]).toMatchObject({ path: '/api/assets/A/transcription', body: { text: 'Dear Sir', revision: 0 } })
    expect(pane.get('[data-transcription]').text()).toBe('Dear Sir')
    expect(asked.some(({ path }) => path.endsWith('/transcriptions'))).toBe(false)
  })

  it('says that a text was not saved when its page is open again', async () => {
    const pane = await open([page('A'), page('B')])
    await press(pane, '[data-write]')
    await field(pane).setValue('Dear Sir')
    let lose: () => void = () => {}
    answer = ({ path }) => (path.endsWith('/transcription') ? new Promise<Response>((_resolve, reject) => { lose = () => reject(new TypeError('offline')) }) as never : null)
    await pane.get('.page-text form').trigger('submit')
    await press(pane, '[data-page="B"]')
    const marked = vi.fn()
    vi.stubGlobal('prksOfflineMarkEntityChanged', marked)
    lose()
    await flushPromises()
    expect(marked).toHaveBeenCalledOnce()
    expect(pane.find('.page-text [role="alert"]').exists()).toBe(false)
    await press(pane, '[data-page="A"]')
    expect(pane.get('.page-text [role="alert"]').text()).toContain('could not save the text')
    answer = ({ path }) => (path.endsWith('/transcription') ? json({ pages: [page('A', { transcription_revision: 1 }), page('B')] }) : null)
    await pane.get('.page-text form').trigger('submit')
    await flushPromises()
    expect(pane.find('.page-text [role="alert"]').exists()).toBe(false)
  })

  it('shows another text that came first, and lets the user choose', async () => {
    const pane = await open([page('A')])
    await press(pane, '[data-write]')
    await field(pane).setValue('Mine')
    answer = ({ path }) => (path.endsWith('/transcription')
      ? json({ error: 'changed', code: 'TRANSCRIPTION_CHANGED', text: 'Theirs', revision: 4, pages: [page('A', { transcription_revision: 4 })] }, 409) : null)
    await pane.get('.page-text form').trigger('submit')
    await flushPromises()
    expect(pane.get('[data-transcription-clash] blockquote').text()).toBe('Theirs')
    answer = ({ path }) => (path.endsWith('/transcription') ? json({ pages: [page('A', { transcription_revision: 5 })] }) : null)
    await press(pane, '[data-transcription-clash] button')
    expect(written('/transcription').at(-1)!.body).toEqual({ text: 'Mine', revision: 4 })
    expect(pane.get('[data-transcription]').text()).toBe('Mine')
  })

  it.each([
    ['got no answer', () => json({ error: 'No answer' }, 500)],
    ['met another text', () => json({ error: 'changed', code: 'TRANSCRIPTION_CHANGED', text: 'Theirs', revision: 4, pages: [page('A', { transcription_revision: 4 })] }, 409)],
  ])('asks before a text goes that was set back while its save %s', async (_name, reply) => {
    const tab = { tabId: 'T' }
    answer = ({ path }) => (path.endsWith('/transcriptions') ? texts(['A', 'First', 1]) : null)
    const pane = await open([page('A', { transcription_revision: 1 })], {}, tab)
    await press(pane, '[data-transcribe]')
    await field(pane).setValue('Mine')
    let respond = (_: Response) => undefined as void
    answer = ({ path }) => (path.endsWith('/transcription') ? new Promise<Response>((resolve) => { respond = resolve }) as never : null)
    await pane.get('.page-text form').trigger('submit')
    await field(pane).setValue('First')
    respond(reply())
    await flushPromises()
    expect(await assessDetailEditLeave(tab)).not.toBeNull()
  })

  it('keeps a newer text that arrived before the answer of Save', async () => {
    const pages = [page('A', { transcription_revision: 1 })]
    answer = ({ path }) => (path.endsWith('/transcriptions') ? texts(['A', 'First', 1]) : null)
    const pane = await open(pages)
    await press(pane, '[data-transcribe]')
    await field(pane).setValue('Mine')
    let reply = (_: Response) => undefined as void
    answer = ({ path }) => (path.endsWith('/transcription') ? new Promise<Response>((resolve) => { reply = resolve }) as never
      : path.endsWith('/transcriptions') ? texts(['A', 'Theirs', 3]) : null)
    await pane.get('.page-text form').trigger('submit')
    const mine = json({ pages: [page('A', { transcription_revision: 2 })] })
    putPages(`W-${number}`, [page('A', { transcription_revision: 3 })])
    await flushPromises()
    reply(mine)
    await flushPromises()
    expect(pane.get('[data-transcription]').text()).toBe('Theirs')
  })

  it('offers the newest text when an older conflict arrives after it', async () => {
    answer = ({ path }) => (path.endsWith('/transcriptions') ? texts(['A', 'First', 1]) : null)
    const pane = await open([page('A', { transcription_revision: 1 })])
    await press(pane, '[data-transcribe]')
    await field(pane).setValue('Mine')
    let reply = (_: Response) => undefined as void
    answer = ({ path }) => (path.endsWith('/transcription') ? new Promise<Response>((resolve) => { reply = resolve }) as never
      : path.endsWith('/transcriptions') ? texts(['A', 'Third', 3]) : null)
    await pane.get('.page-text form').trigger('submit')
    const second = json({ error: 'changed', code: 'TRANSCRIPTION_CHANGED', text: 'Second', revision: 2, pages: [page('A', { transcription_revision: 2 })] }, 409)
    putPages(`W-${number}`, [page('A', { transcription_revision: 3 })])
    await flushPromises()
    reply(second)
    await flushPromises()
    expect(pane.get('[data-transcription-clash] blockquote').text()).toBe('Third')
    await pane.findAll('[data-transcription-clash] button')[1]!.trigger('click')
    await flushPromises()
    expect(pane.get('[data-transcription]').text()).toBe('Third')
  })

  it('keeps the text of a page that somebody deleted, until the user discards it', async () => {
    const pane = await open([page('A'), page('B')])
    await press(pane, '[data-write]')
    await field(pane).setValue('Long work')
    putPages(`W-${number}`, [page('B')])
    await flushPromises()
    expect([now(pane), pane.get('[data-transcription-orphan] blockquote').text()]).toEqual(['B', 'Long work'])
    await press(pane, '[data-transcription-orphan] button')
    expect(pane.find('[data-transcription-orphan]').exists()).toBe(false)
  })

  it('asks before a text goes while PRKS can have the text of an earlier save', async () => {
    const tab = { tabId: 'T' }
    answer = ({ path }) => (path.endsWith('/transcriptions') ? texts(['A', 'First', 1]) : null)
    const pane = await open([page('A', { transcription_revision: 1 })], {}, tab)
    await press(pane, '[data-transcribe]')
    for (const [text, status] of [['Mine', 500], ['First', 500], ['First', 400]] as const) {
      await field(pane).setValue(text)
      answer = ({ path }) => (path.endsWith('/transcription') ? json({ error: 'No' }, status) : null)
      await pane.get('.page-text form').trigger('submit')
      await flushPromises()
      expect(await assessDetailEditLeave(tab)).not.toBeNull()
    }
    answer = ({ path }) => (path.endsWith('/transcription') ? json({ pages: [page('A', { transcription_revision: 2 })] }) : null)
    await pane.get('.page-text form').trigger('submit')
    await flushPromises()
    expect(await assessDetailEditLeave(tab)).toBeNull()
  })

  it('reads the text of a page that replaced another one with the same revision', async () => {
    let rows: [string, string, number][] = [['A', 'First', 1]]
    answer = ({ path }) => (path.endsWith('/transcriptions') ? texts(...rows) : null)
    const pane = await open([page('A', { transcription_revision: 1 })])
    rows = [['B', 'Second', 1]]
    putPages(pane.props('workId'), [page('B', { transcription_revision: 1 })])
    await flushPromises()
    expect(pane.get('[data-transcription]').text()).toBe('Second')
  })

  it('asks before the pane closes when the text was taken back during its save', async () => {
    const tab = { tabId: 'T' }
    const asks = async () => await assessDetailEditLeave(tab) !== null
    const pane = await open([page('A')], {}, tab)
    await press(pane, '[data-write]')
    await field(pane).setValue('Dear Sir')
    let reply = (_: Response) => undefined as void
    answer = ({ path }) => (path.endsWith('/transcription') ? new Promise<Response>((resolve) => { reply = resolve }) as never : null)
    await pane.get('.page-text form').trigger('submit')
    await field(pane).setValue('')
    expect(await asks()).toBe(true)
    reply(json({ pages: [page('A', { transcription_revision: 1 })] }))
    await flushPromises()
    expect(await asks()).toBe(true)
    await field(pane).setValue('Dear Sir')
    expect(await asks()).toBe(false)
  })

  it('keeps the choice of a page while the text of another page is saved', async () => {
    const pane = await open([page('A'), page('B')])
    await press(pane, '[data-write]')
    await field(pane).setValue('Mine')
    answer = ({ path }) => (path.endsWith('/transcription')
      ? json({ error: 'changed', code: 'TRANSCRIPTION_CHANGED', text: 'Theirs', revision: 4, pages: [page('A', { transcription_revision: 4 }), page('B')] }, 409) : null)
    await pane.get('.page-text form').trigger('submit')
    await flushPromises()
    await press(pane, '[data-page="B"]')
    await press(pane, '[data-write]')
    await field(pane).setValue('Second page')
    answer = ({ path }) => (path.endsWith('/transcription')
      ? json({ pages: [page('A', { transcription_revision: 4 }), page('B', { transcription_revision: 1 })] }) : null)
    await pane.get('.page-text form').trigger('submit')
    await flushPromises()
    expect(pane.get('[data-transcription]').text()).toBe('Second page')
    await press(pane, '[data-page="A"]')
    expect(pane.get('[data-transcription-clash] blockquote').text()).toBe('Theirs')
  })

  it('reads the pages again when the text of one does not come, because the page is gone', async () => {
    const left = { transcription_revision: 1 }
    let there = [page('B', left)]
    answer = ({ path }) => (path.endsWith('/transcriptions') ? texts(['B', 'Second page', 1])
      : path.startsWith('/api/works/') ? json({ pictures: there }) : null)
    const pane = await open([page('A', left), page('B', left)])
    expect(pane.get('.page-text [role="alert"]').text()).toContain('could not get the text')
    there = [page('B', left)]
    await press(pane, '.page-text [role="alert"] button')
    expect([order(pane), pane.get('[data-transcription]').text()]).toEqual([['B'], 'Second page'])
  })

  it('reads only the text of the page that is shown', async () => {
    const left = { transcription_revision: 1 }
    answer = ({ path, query }) => (path.endsWith('/transcriptions') ? texts([query.slice('pages='.length), `Text ${query}`, 9]) : null)
    const pages = ['A', 'B', 'C'].map((id) => page(id, left))
    const pane = await open(pages)
    putPages(pane.props('workId'), [pages[0]!, page('B', { transcription_revision: 2 }), pages[2]!])
    await flushPromises()
    await press(pane, '[data-page="C"]')
    await press(pane, '[data-page="A"]')
    expect(asked.filter(({ path }) => path.endsWith('/transcriptions')).map(({ query }) => query)).toEqual(['pages=A', 'pages=C'])
  })

  it('looks for what the search found in parts, until a page holds it as it was typed', async () => {
    const ids = Array.from({ length: 250 }, (_, at) => `P${at}`)
    const hunts: string[][] = []
    answer = ({ path, query }) => {
      if (!path.endsWith('/transcriptions')) return null
      const asked = decodeURIComponent(query.slice('pages='.length)).split(',')
      if (asked.length > 1) hunts.push(asked)
      const long = asked.slice(0, 60).filter((id) => id !== 'P10')
      return texts(...long.map((id): [string, string, number] => [id, id === 'P3' ? 'The listing' : id === 'P130' ? 'The list' : id, 1]))
    }
    const pane = await open(ids.map((id) => page(id, { transcription_revision: 1 })), { found: ['list'] })
    await vi.waitFor(() => expect(now(pane)).toBe('P130'))
    expect(pane.get('[data-transcription] mark').text()).toBe('list')
    expect(hunts.map((asked) => [asked[0], asked.length])).toEqual([['P0', 100], ['P60', 100], ['P120', 100]])
  })

  it('scrolls to the place where the words of a phrase stand together', async () => {
    const shown: string[] = []
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) { shown.push(this.textContent) }
    onTestFinished(() => { Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView') })
    answer = ({ path }) => (path.endsWith('/transcriptions') ? texts(['A', 'The first edition.\n\nThe first list', 1]) : null)
    await open([page('A', { transcription_revision: 1 })], { found: ['first list'] })
    await vi.waitFor(() => expect(shown).toContain('first list'))
    expect(shown).not.toContain('first')
  })

  it('offers Retry when the page that the search found did not come', async () => {
    answer = ({ path }) => { if (path.endsWith('/transcriptions')) throw new TypeError('offline'); return null }
    const pane = await open([page('A'), page('B', { transcription_revision: 1 })], { found: ['list'] })
    expect(now(pane)).toBe('A')
    answer = ({ path }) => (path.endsWith('/transcriptions') ? texts(['B', 'The list', 1]) : null)
    await press(pane, '.page-text [role="alert"] button')
    expect([now(pane), pane.get('[data-transcription] mark').text()]).toEqual(['B', 'list'])
  })

  it('asks before Cancel drops a text', async () => {
    const ask = vi.fn(async () => false)
    vi.stubGlobal('prksConfirmUnsavedRouteLeave', ask)
    const pane = await open([page('A')])
    await press(pane, '[data-write]')
    await field(pane).setValue('Long work')
    await pane.get('.page-text__actions button[type="button"]').trigger('click')
    await flushPromises()
    expect([ask.mock.calls.length, (field(pane).element as HTMLTextAreaElement).value]).toEqual([1, 'Long work'])
  })

  it('drops only the text that the user was asked about', async () => {
    let yes = (_: boolean) => undefined as void
    vi.stubGlobal('prksConfirmUnsavedRouteLeave', () => new Promise<boolean>((resolve) => { yes = resolve }))
    const pane = await open([page('A'), page('B')])
    for (const [id, typed] of [['B', 'Second page'], ['A', 'First page']] as const) {
      await press(pane, `[data-page="${id}"]`)
      await press(pane, '[data-write]')
      await field(pane).setValue(typed)
    }
    await press(pane, '.page-text__actions button[type="button"]')
    putPages(pane.props('workId'), [page('B')])
    await flushPromises()
    expect(now(pane)).toBe('B')
    yes(true)
    await flushPromises()
    expect((field(pane).element as HTMLTextAreaElement).value).toBe('Second page')
  })

  it('opens the page with a word that a line breaks, and marks the whole word', async () => {
    answer = ({ path }) => (path.endsWith('/transcriptions') ? texts(['A', 'Dear Sir', 1], ['B', 'The har-\nbour office', 1]) : null)
    const pages = [page('A', { transcription_revision: 1 }), page('B', { transcription_revision: 1 })]
    for (const [found, marked] of [['harbour', 'har-\nbour'], ['bour', 'bour'], ['har', 'har-\nbour'], ['harbour office', 'har-\nbour office']] as const) {
      const pane = await open(pages, { found: [found] })
      expect([now(pane), pane.get('[data-transcription] mark').element.textContent]).toEqual(['B', marked])
      expect(pane.get('[data-transcription]').element.textContent).toBe('The har-\nbour office')
      pane.unmount()
    }
  })

  it('opens the page that holds what the search found', async () => {
    answer = ({ path }) => (path.endsWith('/transcriptions') ? texts(['A', 'Dear Sir', 1], ['B', 'The first list was copied', 2]) : null)
    const pane = await open([page('A', { transcription_revision: 1 }), page('B', { transcription_revision: 2 })], { found: ['first captain', 'first'] })
    expect(now(pane)).toBe('B')
    expect(pane.get('[data-transcription] mark').text()).toBe('first')
  })

  it('opens the page with a word that starts as the search, and with the words of a phrase in their order', async () => {
    answer = ({ path }) => (path.endsWith('/transcriptions') ? texts(['A', 'The cart of the list, the first', 1], ['B', 'An artist wrote the first list', 1]) : null)
    const pages = [page('A', { transcription_revision: 1 }), page('B', { transcription_revision: 1 })]
    const word = await open(pages, { found: ['art'] })
    expect([now(word), word.findAll('mark').map((one) => one.text())]).toEqual(['B', ['artist']])
    expect(now(await open(pages, { found: ['first list', 'list'] }))).toBe('B')
    answer = ({ path }) => (path.endsWith('/transcriptions') ? texts(['A', 'The first listing', 1], ['B', 'The first list', 1]) : null)
    expect(now(await open(pages, { found: ['first list', 'list'] }))).toBe('B')
    answer = ({ path }) => (path.endsWith('/transcriptions') ? texts(['A', 'A list, the first', 1], ['B', 'The first listing', 1]) : null)
    expect(now(await open(pages, { found: ['first list', 'list'] }))).toBe('B')
  })

  it('reads a text that another pane saved before it is changed', async () => {
    let revision = 1
    answer = ({ path }) => (path.endsWith('/transcriptions') ? texts(['A', `Text ${revision}`, revision]) : null)
    const pane = await open([page('A', { transcription_revision: 1 })])
    expect(pane.get('[data-transcription]').text()).toBe('Text 1')
    revision = 2
    picturesOfWork({ id: pane.props('workId'), pictures: [page('A', { transcription_revision: 2 })] })
    await pane.vm.$nextTick()
    await press(pane, '[data-write]')
    expect((field(pane).element as HTMLTextAreaElement).value).toBe('Text 2')
  })
})

describe('adding pages', () => {
  const file = (name: string, head = '\xff\xd8\xff') => new File([Uint8Array.from(head, (one) => one.charCodeAt(0))], name)
  const item = (id: string, status = 'ready') => ({
    id, original_filename: `${id}.jpg`, sha256: '', byte_size: 3, revision: 0, status, created_at: '', updated_at: '',
    imported_at: null, imported_work_id: status === 'imported' ? 'W' : null, deleted_at: null, draft: null, pdf: null, media_format: 'jpg',
  })
  async function pick(pane: Pane, files: File[]) {
    const input = pane.get('.page-strip input[type=file]')
    Object.defineProperty(input.element, 'files', { value: files, configurable: true })
    await input.trigger('change')
    await vi.waitFor(() => { if (pane.get('[data-add-pages]').attributes('disabled') !== undefined) throw new Error('busy') })
    await flushPromises()
  }

  it('puts the files in the order of their names', async () => {
    const { pictures, others } = await picturesOf([file('scan 10.jpg'), file('Scan 2.jpg'), file('a.txt', 'text'), file('scan 1.jpg')])
    expect(pictures.map(({ name, type }) => [name, type])).toEqual([['scan 1.jpg', 'image/jpeg'], ['Scan 2.jpg', 'image/jpeg'], ['scan 10.jpg', 'image/jpeg']])
    expect(others.map(({ name }) => name)).toEqual(['a.txt'])
  })

  it('sends them, and gives them to the source together', async () => {
    const pane = await show(['A'])
    let sent = 0
    answer = ({ method, path }) => {
      if (method === 'POST' && path === '/api/processing-items') return json({ item: { ...item(`PI-${++sent}`), draft: null, status: 'imported', imported_work_id: 'W' }, created: true, duplicates: null }, 201)
      if (path === '/api/processing-items/PI-1/import') return json({})
      return path.startsWith('/api/works/') ? json({ pictures: [page('A'), page('B'), page('C')] }) : null
    }
    await pick(pane, [file('2.jpg'), file('1.jpg')])
    expect(asked.find(({ path }) => path.endsWith('/import'))!.body).toEqual({ work_id: pane.props().workId, revision: 0, page_items: [{ id: 'PI-2', revision: 0 }] })
    expect([order(pane), now(pane)]).toEqual([['A', 'B', 'C'], 'B'])
  })

  it('leaves the reading place alone when the pane closed before they arrived', async () => {
    const save = vi.fn()
    window.prksReadingPlaces = { open: () => null, save }
    const pane = await show(['A'])
    const { pages } = pane.props().pictures
    answer = ({ method, path }) => {
      if (method === 'POST' && path === '/api/processing-items') return json({ item: item('PI-1', 'imported'), created: true, duplicates: null }, 201)
      return path.startsWith('/api/works/') ? json({ pictures: [page('A'), page('B')] }) : null
    }
    const input = pane.get('.page-strip input[type=file]')
    Object.defineProperty(input.element, 'files', { value: [file('1.jpg')], configurable: true })
    await input.trigger('change')
    pane.unmount()
    await vi.waitFor(() => { expect(pages).toHaveLength(2) })
    await flushPromises()
    expect(save).not.toHaveBeenCalled()
    delete window.prksReadingPlaces
  })

  it('reads the list again, and sends nothing twice, when only its answer got lost', async () => {
    const pane = await show(['A'])
    let lost = true
    answer = ({ method, path }) => {
      if (method === 'POST' && path === '/api/processing-items') return json({ item: { ...item('PI-1'), draft: null, status: 'imported', imported_work_id: 'W' }, created: true, duplicates: null }, 201)
      if (path.endsWith('/import')) return json({})
      if (!path.startsWith('/api/works/')) return null
      if (lost) throw new TypeError('Failed to fetch')
      return json({ pictures: [page('A'), page('B')] })
    }
    await pick(pane, [file('1.jpg')])
    expect(pane.get('[role="alert"]').text()).toContain('The pages were added.')
    lost = false
    await press(pane, '.work-pictures__note--failed button')
    expect([order(pane), now(pane)]).toEqual([['A', 'B'], 'B'])
    expect(asked.filter(({ method, path }) => method === 'POST' && path === '/api/processing-items')).toHaveLength(1)
    expect(pane.find('[role="alert"]').exists()).toBe(false)
  })

  it('takes the pages as added when only the answer of the import got lost', async () => {
    const pane = await show(['A'])
    let asks = 0
    answer = ({ method, path }) => {
      if (method === 'POST' && path === '/api/processing-items') return json({ item: item('PI-1', 'deleted'), created: true, duplicates: null }, 201)
      if (path.endsWith('/import') && !asks++) throw new TypeError('Failed to fetch')
      return path.startsWith('/api/works/') ? json({ pictures: [page('A'), page('B')] }) : null
    }
    await pick(pane, [file('1.jpg')])
    expect(order(pane)).toEqual(['A', 'B'])
    expect(pane.find('[role="alert"]').exists()).toBe(false)
  })

  it('asks with the same pictures until it knows whether they became pages', async () => {
    const pane = await show(['A'])
    let lost = true
    answer = ({ method, path }) => {
      if (method === 'POST' && path === '/api/processing-items') return json({ item: item('PI-1', 'deleted'), created: true, duplicates: null }, 201)
      if (lost) throw new TypeError('Failed to fetch')
      return path.startsWith('/api/works/') ? json({ pictures: [page('A'), page('B')] }) : null
    }
    await pick(pane, [file('1.jpg')])
    expect(pane.get('[role="alert"]').text()).toContain('PRKS does not know yet whether the pages were added.')
    expect(pane.get('[data-add-pages]').attributes('disabled')).toBeDefined()
    expect(asked.some(({ method }) => method === 'DELETE')).toBe(false)
    lost = false
    await press(pane, '.work-pictures__note--failed button')
    expect([order(pane), now(pane)]).toEqual([['A', 'B'], 'B'])
    expect(asked.filter(({ method, path }) => method === 'POST' && path === '/api/processing-items')).toHaveLength(1)
    expect(new Set(asked.filter(({ path }) => path.endsWith('/import')).map(({ path }) => path)).size).toBe(1)
    expect(pane.get('[data-add-pages]').attributes('disabled')).toBeUndefined()
  })

  it('tells the refusal when another member took the pictures first', async () => {
    const pane = await show(['A'])
    let sent = 0
    answer = ({ method, path }) => {
      if (method === 'POST' && path === '/api/processing-items') return json({ item: item(`PI-${++sent}`, 'deleted'), created: true, duplicates: null }, 201)
      if (path.endsWith('/import')) return json({ error: 'PROCESSING_ITEM_IMPORTED', code: 'PROCESSING_ITEM_IMPORTED', message: 'Taken.' }, 409)
      return /PI-\d$/.test(path) ? json({ ...item(path.slice(-4), 'imported'), imported_work_id: 'ANOTHER' }) : null
    }
    await pick(pane, [file('1.jpg'), file('2.jpg')])
    expect(pane.get('[role="alert"]').text()).toContain('Taken.')
    expect(asked.filter(({ method }) => method === 'DELETE')).toHaveLength(2)
    expect(order(pane)).toEqual(['A'])
  })

  it('leaves nothing behind when one of them is refused', async () => {
    const pane = await show(['A'])
    const deleted: string[] = []
    let sent = 0
    answer = ({ method, path, query }) => {
      if (method === 'DELETE') { deleted.push(`${path}?${query}`); return json({}) }
      if (method === 'POST' && path === '/api/processing-items' && ++sent === 2) return json({ error: 'PROCESSING_PICTURE_UNREADABLE', code: 'PROCESSING_PICTURE_UNREADABLE', message: 'PRKS cannot read this picture.' }, 422)
      if (method === 'POST') return json({ item: { ...item('PI-1'), status: 'deleted', revision: 3 }, created: true, duplicates: null }, 201)
      return path.endsWith('/PI-1') ? json({ ...item('PI-1'), status: 'deleted' }) : null
    }
    await pick(pane, [file('1.jpg'), file('2.jpg')])
    expect(deleted).toEqual(['/api/processing-items/PI-1?revision=3'])
    expect(pane.get('[role="alert"]').text()).toBe('“2.jpg”: PRKS cannot read this picture. Leave it out, or choose another copy.')
    expect(order(pane)).toEqual(['A'])
  })

  it('takes only pictures', async () => {
    const pane = await show(['A'])
    await pick(pane, [file('1.jpg'), file('notes.txt', 'text')])
    expect(pane.get('[role="alert"]').text()).toBe('“notes.txt” is not a picture that PRKS can show. Nothing was added.')
    expect(asked.some(({ method }) => method === 'POST')).toBe(false)
  })
})

describe('pages that stay at a library', () => {
  const size = { width: 2600, height: 3900, tile: 1024, tile_height: 1024, scales: [1, 2, 4], frames: 1, place: 'none', has_copy: false }

  it('asks for the pictures through PRKS, and names the library and the terms', async () => {
    answer = ({ path }) => (path.endsWith('/iiif-picture') ? json(size) : null)
    const pane = await show(['A', 'B'], null, library)
    expect(asked.map(({ path }) => path)).toContain('/api/assets/A/iiif-picture')
    expect(view.open).toHaveBeenLastCalledWith('A', expect.objectContaining({ width: 2600, atLibrary: true }), 0)
    expect(pane.get('[data-page="B"] img').attributes('src')).toBe('/api/assets/B/iiif-picture/small?turn=0')
    expect(pane.get('[data-page-now]').text()).toBe('Page 1 of 2 · Ar')
    expect((await show(['A'], null, { ...library, left_out: 3 })).get('[data-left-out]').text()).toBe('3 pages have no picture of the whole page that PRKS can show')
    const line = pane.get('[data-library-line]')
    expect(line.text()).toContain('Pictures from Example Library')
    expect(line.text()).toContain('Public domain')
    expect(line.text()).toContain('The pictures stay at the library')
  })

  it('saves one page in PRKS and then shows the stored one', async () => {
    answer = ({ path, method }) => (path.endsWith('/iiif-picture') ? json(size)
      : method === 'PUT' ? json({ pages: [page('A'), page('B', { url: null })] }) : null)
    const pane = await show(['A', 'B'], null, library)
    await choose(pane, 'keep')
    expect(asked.filter(({ method }) => method === 'PUT').map(({ path }) => path)).toEqual(['/api/assets/A/iiif-picture/file'])
    expect(view.open).toHaveBeenLastCalledWith('A', expect.objectContaining({ width: 1800 }), 0)
    expect(pane.get('[data-library-line]').text()).toContain('1 of 2 pages are saved')
    pane.get('[data-page-menu]').element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()
    expect(document.querySelector('[data-page-action="keep"]')).toBeNull()
    expect(document.querySelector('[data-page-action="download"]')).not.toBeNull()
  })

  it('shows the stored page when the answer to saving it was lost', async () => {
    const listeners: ((state: string) => void)[] = []
    const tellState = (state: string) => { listeners.forEach((run) => { run(state) }) }
    vi.stubGlobal('prksOfflineRuntimeState', () => 'online')
    vi.stubGlobal('prksOfflineRuntimeSubscribe', (run: typeof tellState) => { listeners.push(run); return () => {} })
    let reaches = true
    let stored = false
    answer = ({ path, method }) => {
      if (path.endsWith('/iiif-picture')) return json(size)
      if (method === 'PUT') { stored = true; throw new TypeError('lost') }
      if (!path.startsWith('/api/works/')) return null
      if (!reaches) throw new TypeError('offline')
      return json({ pictures: [page('A', stored ? {} : { url: null }), page('B', { url: null })] })
    }
    const shownFrom = () => (view.open.mock.lastCall![1] as { atLibrary?: boolean }).atLibrary ?? false
    const pane = await show(['A', 'B'], null, library)
    await choose(pane, 'keep')
    expect([shownFrom(), pane.find('[role="alert"]').exists()]).toEqual([false, false])

    stored = reaches = false
    const other = await show(['A', 'B'], null, library)
    await choose(other, 'keep')
    expect([shownFrom(), other.find('[role="alert"]').exists()]).toEqual([true, true])
    reaches = true
    tellState('offline')
    await flushPromises()
    tellState('online')
    await flushPromises()
    expect([shownFrom(), other.find('[role="alert"]').exists()]).toEqual([false, false])
  })

  it('shows a page from PRKS that another pane saved meanwhile', async () => {
    answer = ({ path }) => (path.endsWith('/iiif-picture') ? json(size) : null)
    const pane = await show(['A', 'B'], null, library)
    await pane.get('[data-page="B"]').trigger('click')
    await flushPromises()
    putPages(`W-${number}`, [page('A'), page('B', { url: null })])
    await flushPromises()
    await pane.get('[data-page="A"]').trigger('click')
    await flushPromises()
    expect(view.open).toHaveBeenLastCalledWith('A', expect.objectContaining({ width: 1800 }), 0)
  })

  it('offers no copy when the terms or the role do not allow one', async () => {
    const closed = await show(['A', 'B'], null, library, false)
    closed.get('[data-page-menu]').element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()
    expect([...document.querySelectorAll('[data-page-action]')].map((one) => one.getAttribute('data-page-action'))).toEqual(['compare', 'later', 'delete'])
  })

  it('keeps regions and transcription readable when the library does not answer', async () => {
    answer = ({ path }) => (path.endsWith('/iiif-picture') ? json({ error: 'The library did not answer.', code: 'IIIF_UNAVAILABLE' }, 502)
      : path.endsWith('/transcriptions') ? json({ transcriptions: [{ asset_id: 'A', text: 'Domine labia mea', revision: 1 }] }) : null)
    const pictures = picturesOfWork({ id: 'W-silent', pictures_from: library, pictures: [page('A', { url: null, transcription_revision: 1, regions: [region('A', { comment: 'A gilded letter' })] })] })!
    const pane = mount(WorkPicturesPane, { attachTo: document.body, props: { workId: 'W-silent', title: 'Hours', pictures, place: null } })
    await flushPromises()
    expect(pane.get('.work-pictures__problem').text()).toContain('can still be read')
    const panel = pane.get('[data-picture-panel]')
    expect([panel.isVisible(), pane.get('[data-transcription]').text()]).toEqual([true, 'Domine labia mea'])
    expect(panel.text()).toContain('A gilded letter')
  })

  it.each([
    ['http://creativecommons.org/licenses/by-nc/4.0/', 'CC BY-NC 4.0'],
    ['https://www.creativecommons.org/publicdomain/zero/1.0/', 'CC0'],
    ['http://rightsstatements.org/vocab/InC/1.0/', 'In copyright'],
    ['https://library.example/terms/creativecommons.org/publicdomain/mark/1.0/', ''],
    ['https://library.example/?of=http://rightsstatements.org/vocab/NoC/1.0/', ''],
  ])('names the terms only at their own address: %s', (address, name) => {
    expect(rightsName(address)).toBe(name)
  })

  it('finds words in the text of the library, and opens the page at the place', async () => {
    const box = [0.1, 0.2, 0.3, 0.25]
    let hits: unknown = { hits: [{ asset_id: 'B', before: 'in ', match: 'arca', after: ' Noe', box }], more: false }
    answer = ({ path }) => (path.endsWith('/iiif-picture') ? json(size) : path.endsWith('/iiif-search') ? json(hits) : null)
    readOnly.value = true
    const pane = await show(['A', 'B'], null, library)
    await press(pane, '[data-panel]')
    const search = pane.get('[data-library-search]')
    await search.get('input').setValue(' arca ')
    await search.get('form').trigger('submit')
    await flushPromises()
    expect(asked.at(-1)).toMatchObject({ query: 'q=arca' })
    await search.get('li button').trigger('click')
    await flushPromises()
    expect(now(pane)).toBe('B')
    tell.placed({ a: 100, b: 0, c: 0, d: 150, e: 0, f: 0 })
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(view.show).toHaveBeenLastCalledWith({ left: 0.1, top: 0.2, right: 0.3, bottom: 0.25 })
    expect(pane.find('[data-region-draft]').exists()).toBe(true)
    hits = { hits: [], more: false }
    await search.get('form').trigger('submit')
    await flushPromises()
    expect(search.text()).toContain('found nothing')
    expect(pane.find('[data-region-draft]').exists()).toBe(false)
  })

  it('shows no place of an earlier result on the page of a later one', async () => {
    const hit = { asset_id: 'B', before: '', match: 'arca', after: '' }
    answer = ({ path }) => (path.endsWith('/iiif-picture') ? json(size) : path.endsWith('/iiif-search') ? json({ hits: [{ ...hit, box: [0.1, 0.2, 0.3, 0.25] }, { ...hit, box: null }], more: false }) : null)
    const pane = await show(['A', 'B'], null, library)
    await press(pane, '[data-panel]')
    const search = pane.get('[data-library-search]')
    await search.get('input').setValue('arca')
    await search.get('form').trigger('submit')
    await flushPromises()
    const [boxed, whole] = search.findAll('li button')
    await boxed!.trigger('click')
    await flushPromises()
    view.show.mockClear()
    await whole!.trigger('click')
    tell.placed({ a: 100, b: 0, c: 0, d: 150, e: 0, f: 0 })
    await new Promise((resolve) => requestAnimationFrame(resolve))
    await pane.get('[data-page="A"]').trigger('click')
    await boxed!.trigger('click')
    await flushPromises()
    tell.placed({ a: 100, b: 0, c: 0, d: 150, e: 0, f: 0 })
    await whole!.trigger('click')
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(view.show).not.toHaveBeenCalled()
  })
})
