import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { PicturePage } from '../../api/pictures'
import { inPicture, type Matrix, type Point } from './region-shape'
import type { PictureViewEvents } from './viewer'
import { followPlaceLink, openPlaces } from '../places/open'
import { picturesOfWork, putPages } from './pages'
import ComparePictures from './ComparePictures.vue'
import WorkPicturesPane from './WorkPicturesPane.vue'

enableAutoUnmount(afterEach)

/** A viewer whose picture is 100 by 200 pixels and stands where the test says. */
interface FakeView { on: PictureViewEvents; follow: Mock<(matrix: Matrix) => void>; open: Mock; move: Mock; show: Mock; turn: Mock; zoomBy: Mock }
let views: FakeView[] = []
function fakeView(on: PictureViewEvents) {
  const view = {
    on, open: vi.fn(), turn: vi.fn(), zoomBy: vi.fn(), fullSize: vi.fn(), fit: vi.fn(), move: vi.fn(), show: vi.fn(), fill: vi.fn(), destroy: vi.fn(),
    follow: vi.fn((matrix: Matrix) => { on.placed(matrix) }),
  }
  views.push(view)
  return view
}
vi.mock('./viewer', () => ({ MOST_ZOOM: 8, pictureView: async (_host: HTMLElement, on: PictureViewEvents) => fakeView(on) }))

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const page = (id: string): PicturePage => ({ asset_id: id, url: `/api/assets/${id}/content?v=1`, name: `${id}.jpg`, format: 'jpg', byte_size: 9, turn: 0, may_keep: false, changed: 1, regions: [], transcription_revision: 0 })
let works: Record<string, unknown>
let down = ''

beforeEach(() => {
  views = []
  works = {}
  down = ''
  vi.stubGlobal('prksOfflineWorksBrowseFetch', async () => ({ value: [] }))
  vi.stubGlobal('prksRecordPreview', async (_kind: string, id: string) => ({ record: works[id] ?? null, gone: false }))
  vi.stubGlobal('fetch', async (url: string) => {
    const [path = ''] = String(url).split('?')
    if (down && path.includes(down)) throw new TypeError('offline')
    if (path.endsWith('/picture')) return json({ width: 100, height: 200, tile: 512, tile_height: 512, scales: [1], frames: 1, place: 'none', has_copy: false })
    return json(works[path.split('/').at(-1)!] ?? { transcriptions: [] })
  })
})
afterEach(() => { vi.unstubAllGlobals() })

const at = (scale: number, e = 0, f = 0): Matrix => ({ a: 100 * scale, b: 0, c: 0, d: 200 * scale, e, f })
const followed = ({ follow }: FakeView, there: Matrix) => {
  const last = follow.mock.lastCall![0]
  expect(Object.values(last)).toEqual(Object.values(there).map((one: number) => expect.closeTo(one, 6) as number))
}
async function open(second = { workId: 'W-2', title: 'Plan of 1841', pages: [page('X'), page('Y')] as PicturePage[], page: 'X' }) {
  const pane = mount(ComparePictures, { attachTo: document.body, props: { first: { workId: 'W-1', title: 'Chart of 1786', pages: [page('A')], page: 'A' }, second } })
  await flushPromises()
  views[0]!.on.placed(at(1))
  views[1]?.on.placed(at(3, 7, 7))
  await flushPromises()
  return pane
}
type Pane = Awaited<ReturnType<typeof open>>
const side = (pane: Pane, which: 0 | 1) => pane.findAll('.compare__view')[which]!
const press = async (pane: { get: Pane['get'] }, selector: string) => {
  await pane.get(selector).trigger('click')
  await flushPromises()
}

describe('two pictures that are compared', () => {
  it('move together, whichever one the user moves', async () => {
    const pane = await open()
    const [first, second] = views as [FakeView, FakeView]
    followed(second, at(1))
    first.on.placed(at(2, -30, 10))
    followed(second, at(2, -30, 10))
    first.follow.mockClear()
    await side(pane, 1).trigger('pointerdown')
    second.on.placed(at(4, 5, 6))
    followed(first, at(4, 5, 6))
    await side(pane, 1).trigger('keydown', { key: 'ArrowDown' })
    expect([second.move.mock.calls, first.move.mock.calls]).toEqual([[[0, 0.2]], []])
  })

  it('fit after the user set the same two points, also with the keyboard', async () => {
    const pane = await open()
    const [first, second] = views as [FakeView, FakeView]
    await press(pane, '[data-align]')
    expect(pane.get('.compare__stage').classes()).toContain('compare__stage--beside')
    // Each picture moves alone now.
    second.follow.mockClear()
    first.on.placed(at(1, 0, 0))
    second.on.placed(at(1, 0, 0))
    expect(second.follow).not.toHaveBeenCalled()
    const use = () => pane.get('[data-align-use]').attributes('disabled') === undefined
    for (const point of [{ x: 10, y: 20 }, { x: 30, y: 20 }]) first.on.clicked(point)
    // Outside of the picture there is nothing to point at.
    second.on.clicked({ x: 300, y: 20 })
    second.on.clicked({ x: 40, y: 100 })
    await flushPromises()
    expect([pane.get('[data-align-points]').text(), use()]).toEqual(['Points: 2 of 2 in the first picture, 1 of 2 in the second.', false])
    const host = side(pane, 1)
    Object.defineProperties(host.element, { clientWidth: { value: 160 }, clientHeight: { value: 200 } })
    await host.trigger('keydown', { key: 'Enter' })
    expect([pane.findAll('[data-align-pin]').length, use()]).toEqual([4, true])
    await press(pane, '[data-align-use]')
    // 40 pixels of the second picture are 20 of the first.
    const there = second.follow.mock.lastCall![0]
    const here = (point: Point) => { const { x, y } = inPicture(there, point); return [x * 100, y * 200] }
    expect([here({ x: 10, y: 20 }), here({ x: 30, y: 20 })]).toEqual([[expect.closeTo(40), expect.closeTo(100)], [expect.closeTo(80), expect.closeTo(100)]])
    expect(pane.get('.compare__stage').classes()).toContain('compare__stage--slider')
    await press(pane, '[data-align]')
    await press(pane, '[data-align-reset]')
    followed(second, at(1))
  })

  it('refuse points that are too near, and Escape goes back to the points before', async () => {
    const pane = await open()
    await press(pane, '[data-align]')
    for (const view of views) for (const x of [10, 12]) view.on.clicked({ x, y: 20 })
    await flushPromises()
    await press(pane, '[data-align-use]')
    expect(pane.get('[role="alert"]').text()).toContain('too near')
    await side(pane, 0).trigger('keydown', { key: 'Escape' })
    expect([pane.find('[data-aligning]').exists(), pane.emitted('close')]).toEqual([false, undefined])
    await press(pane, '[data-align]')
    expect(pane.findAll('[data-align-pin]')).toHaveLength(0)
    await side(pane, 0).trigger('keydown', { key: 'Escape' })
    await side(pane, 0).trigger('keydown', { key: 'Escape' })
    expect(pane.emitted('close')).toHaveLength(1)
  })

  it('stand upright again when another page ends the alignment', async () => {
    const pages = [page('A'), page('B')]
    const pane = mount(ComparePictures, { attachTo: document.body, props: { first: { workId: 'W-1', title: 'Chart', pages, page: 'A' }, second: { workId: 'W-2', title: 'Plan', pages: [page('X')], page: 'X' } } })
    await flushPromises()
    const [first, second] = views as [FakeView, FakeView]
    first.on.placed(at(1))
    second.on.placed(at(1))
    await press(pane, '[data-compare-next]')
    expect(second.turn).not.toHaveBeenCalled()
    first.on.placed(at(1))
    second.on.placed({ a: 0, b: 100, c: -200, d: 0, e: 200, f: 0 })
    await press(pane, '[data-compare-previous]')
    expect(second.turn.mock.calls).toEqual([[0]])
  })

  it('zoom with the buttons also when the first one does not come', async () => {
    down = '/A/'
    const pane = await open()
    const [only] = views as [FakeView]
    only.on.zoomed(0.5)
    await press(pane, '[data-compare-in]')
    expect([views.length, only.zoomBy.mock.calls, pane.get('[data-compare-zoom]').text()]).toEqual([1, [[1.4]], '50%'])
  })

  it('zoom with the buttons while the first one is still on its way', async () => {
    const late = new Promise<Response>(() => {})
    const ask = fetch
    vi.stubGlobal('fetch', (url: string) => (String(url).includes('/A/') ? late : ask(url)))
    const pane = mount(ComparePictures, { attachTo: document.body, props: { first: { workId: 'W-1', title: 'Chart', pages: [page('A')], page: 'A' }, second: { workId: 'W-2', title: 'Plan', pages: [page('X')], page: 'X' } } })
    await flushPromises()
    views[0]!.on.zoomed(0.5)
    views[0]!.on.placed(at(1))
    await press(pane, '[data-compare-in]')
    expect([views.length, views[0]!.zoomBy.mock.calls, pane.get('[data-compare-zoom]').text()]).toEqual([1, [[1.4]], '50%'])
  })

  it('forget the points when another page comes', async () => {
    const pane = await open()
    await press(pane, '[data-align]')
    views[0]!.on.placed(at(1))
    views[1]!.on.placed(at(1))
    for (const view of views) for (const x of [10, 60]) view.on.clicked({ x, y: 20 })
    await flushPromises()
    const use = () => pane.get('[data-align-use]').attributes('disabled') === undefined
    expect(use()).toBe(true)
    down = '/Y/'
    await press(pane, '[data-compare-next]')
    expect([use(), pane.get('[data-align-points]').text()]).toEqual([false, 'Points: 0 of 2 in the first picture, 0 of 2 in the second.'])
    // What the user sets on the other half meanwhile stays when the page comes.
    views[0]!.on.clicked({ x: 10, y: 20 })
    down = ''
    await press(pane, '.compare__problem button')
    await flushPromises()
    expect(pane.get('[data-align-points]').text()).toContain('1 of 2 in the first picture')
  })

  it('show the line where the user puts it', async () => {
    const pane = await open()
    const line = pane.get('[data-compare-line]')
    await line.trigger('keydown', { key: 'ArrowRight' })
    expect([line.attributes('aria-valuenow'), (side(pane, 1).element as HTMLElement).style.clipPath]).toEqual(['52', 'inset(0px 0px 0px 52%)'])
    ;(line.element as HTMLElement).setPointerCapture = vi.fn()
    pane.get('.compare__stage').element.getBoundingClientRect = () => ({ left: 100, width: 400 }) as DOMRect
    await line.trigger('pointerdown', { clientX: 300 })
    await line.trigger('pointermove', { clientX: 200 })
    await line.trigger('pointerup')
    await line.trigger('pointermove', { clientX: 400 })
    expect(line.attributes('aria-valuenow')).toBe('25')
    await pane.get('input[value="beside"]').setValue(true)
    expect([pane.find('[data-compare-line]').exists(), (side(pane, 1).element as HTMLElement).style.clipPath]).toEqual([false, ''])
  })

  it('turn the pages of one side, and say when a picture does not come', async () => {
    const pane = await open()
    down = '/Y/'
    await press(pane, '[data-compare-next]')
    expect(pane.get('[data-compare-side="1"] [role="alert"]').text()).toContain('PRKS could not get the picture.')
    down = ''
    await press(pane, '[data-compare-side="1"] [role="alert"] button')
    expect([views[1]!.open.mock.lastCall![0], views.length, pane.get('.compare__page').text()]).toEqual(['Y', 2, '2 of 2'])
    views[1]!.on.placed(at(9))
    followed(views[1]!, at(1))
  })

  it('never show the picture of the page before under the name of the next one', async () => {
    const answers: (() => void)[] = []
    const pane = await open()
    const waits = () => side(pane, 1).classes().includes('compare__view--waits')
    expect(waits()).toBe(false)
    const fetched = globalThis.fetch
    vi.stubGlobal('fetch', (url: string) => new Promise((resolve) => { answers.push(() => { resolve(fetched(url)) }) }))
    await press(pane, '[data-compare-next]')
    expect(waits()).toBe(true)
    views[1]!.on.failed()
    views[1]!.on.placed(at(5))
    await flushPromises()
    expect([waits(), pane.find('[role="alert"]').exists()]).toEqual([true, false])
    answers.forEach((run) => { run() })
    await vi.waitFor(() => { expect(views[1]!.open.mock.lastCall![0]).toBe('Y') })
    views[1]!.on.placed(at(1))
    await flushPromises()
    expect(waits()).toBe(false)
  })

  it('leave the first picture in view when the second one does not come', async () => {
    const pane = await open()
    views[1]!.on.failed()
    await flushPromises()
    const notice = () => (pane.get('[data-compare-side="1"] [role="alert"]').element as HTMLElement).style.left
    expect(notice()).toBe('50%')
    await pane.get('[data-compare-line]').trigger('keydown', { key: 'End' })
    expect(notice()).toBe('100%')
    await pane.get('input[value="beside"]').setValue(true)
    expect(notice()).toBe('')
  })

  it('keep the view of the one that the user looks at when the other one is asked for again', async () => {
    down = '/X/'
    const pane = await open()
    const [first] = views as [FakeView]
    first.on.placed(at(4, -50, -60))
    first.follow.mockClear()
    down = ''
    const button = pane.get('[data-compare-side="1"] [role="alert"] button')
    await button.trigger('pointerdown')
    await button.trigger('click')
    await flushPromises()
    views[1]!.on.placed(at(1))
    await flushPromises()
    expect(first.follow).not.toHaveBeenCalled()
    expect(views[1]!.follow).toHaveBeenCalled()
  })

  it('come when the connection returns, and stay aligned', async () => {
    let tell = (_state: string) => {}
    vi.stubGlobal('prksOfflineRuntimeState', () => 'online')
    vi.stubGlobal('prksOfflineRuntimeSubscribe', (run: typeof tell) => { tell = run; return () => {} })
    const pane = await open()
    const [first, second] = views as [FakeView, FakeView]
    await press(pane, '[data-align]')
    for (const [view, xs] of [[first, [10, 30]], [second, [40, 80]]] as const) {
      view.on.placed(at(1))
      for (const x of xs) view.on.clicked({ x, y: 100 })
    }
    await flushPromises()
    await press(pane, '[data-align-use]')
    const aligned = second.follow.mock.lastCall![0]
    tell('offline')
    second.on.failed()
    await flushPromises()
    expect(pane.find('[data-compare-side="1"] [role="alert"]').exists()).toBe(true)
    tell('online')
    await flushPromises()
    expect(pane.find('[role="alert"]').exists()).toBe(false)
    expect([first.open, second.open].map(({ mock }) => mock.calls.length)).toEqual([1, 2])
    second.on.placed(at(9))
    followed(second, aligned)

    down = '/Y/'
    tell('offline')
    await press(pane, '[data-compare-next]')
    expect(pane.find('[data-compare-side="1"] [role="alert"]').exists()).toBe(true)
    down = ''
    tell('online')
    await flushPromises()
    expect([second.open.mock.lastCall![0], pane.find('[role="alert"]').exists()]).toEqual(['Y', false])
  })
})

describe('links to the second picture', () => {
  it('show no region of a page that was deleted before its picture came', async () => {
    const pages = putPages('W-GONE', ['A', 'B'].map(page))
    const pane = await open({ workId: 'W-GONE', title: 'Atlas', pages, page: 'B' })
    const [, second] = views as [FakeView, FakeView]
    vi.stubGlobal('requestAnimationFrame', (run: () => void) => { run() })
    pane.vm.showInSecond(1, { left: 0, top: 0, right: 0.1, bottom: 0.1 })
    putPages('W-GONE', [page('B')])
    await flushPromises()
    expect(second.open.mock.lastCall![0]).toBe('B')
    second.on.placed(at(1))
    expect(second.show).not.toHaveBeenCalled()
  })

  it('show the region of the last one', async () => {
    const pane = await open()
    const frames: (() => void)[] = []
    vi.stubGlobal('requestAnimationFrame', (run: () => void) => frames.push(run))
    const [one, other] = [{ left: 0, top: 0, right: 0.1, bottom: 0.1 }, { left: 0.5, top: 0.5, right: 0.9, bottom: 0.9 }]
    pane.vm.showInSecond(2, one)
    await flushPromises()
    views[1]!.on.placed(at(1))
    pane.vm.showInSecond(2, other)
    for (const run of frames) run()
    expect(views[1]!.show.mock.calls).toEqual([[other]])
  })
})

describe('pages that change while two pictures are compared', () => {
  it('stay with their pictures, and a deleted one gives way to the next', async () => {
    const pages = putPages('W-CMP', ['A', 'B', 'C'].map(page))
    const pane = await open({ workId: 'W-CMP', title: 'Atlas', pages, page: 'B' })
    const [, second] = views as [FakeView, FakeView]
    const shown = () => [second.open.mock.lastCall![0], pane.get('.compare__page').text()]
    second.open.mockClear()
    putPages('W-CMP', ['B', 'A', 'C'].map(page))
    await flushPromises()
    expect([second.open.mock.calls, pane.get('.compare__page').text()]).toEqual([[], '1 of 3'])
    putPages('W-CMP', [page('A'), page('C')])
    await flushPromises()
    expect(shown()).toEqual(['A', '1 of 2'])
    putPages('W-CMP', [{ ...page('A'), turn: 90 }, page('C')])
    await flushPromises()
    expect(second.open.mock.lastCall![2]).toBe(90)
    await press(pane, '[data-compare-next]')
    expect(shown()).toEqual(['C', '2 of 2'])
    expect(second.open).toHaveBeenCalledTimes(3)
  })
})

describe('the choice of the other picture', () => {
  async function menu(pages: string[]) {
    const pictures = picturesOfWork({ id: `W-${pages.join('')}`, pictures: pages.map(page) })!
    const pane = mount(WorkPicturesPane, { attachTo: document.body, props: { workId: `W-${pages.join('')}`, title: 'Chart', pictures } })
    await flushPromises()
    pane.get('[data-page-menu]').element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()
    document.querySelector<HTMLElement>('[data-page-action="compare"]')!.click()
    await vi.waitFor(() => { if (document.querySelector('[data-page-action]')) throw new Error('open') })
    await flushPromises()
    return pane
  }

  const putInTab = (element: Element, id: string) => {
    const root = document.createElement('div')
    root.getClientRects = () => [{}] as unknown as DOMRectList
    element.before(root)
    root.append(element)
    vi.stubGlobal('prksForEachLiveTabContext', (run: (owner: unknown) => void) => { run({ root, tabId: 't', getEntity: () => ({ id }), getResource: () => null }) })
  }

  it('offers the pages of the comparison to the notes, not the page under it', async () => {
    const pane = await menu(['P', 'Q', 'R'])
    await vi.waitFor(() => { expect(pane.find('[data-compare]').exists()).toBe(true) })
    putInTab(pane.element, 'W-PQR')
    const pageNow = () => openPlaces('t').map(({ place }) => place)
    expect(pageNow()).toEqual([{ kind: 'page', page: 1 }, { kind: 'page', page: 2 }])
    await press(pane, '[data-compare-side="0"] [data-compare-next]')
    await press(pane, '[data-compare-side="0"] [data-compare-next]')
    expect(pageNow()).toEqual([{ kind: 'page', page: 3 }, { kind: 'page', page: 2 }])
    await press(pane, '[data-compare-end]')
    expect(pageNow()).toEqual([{ kind: 'page', page: 1 }])
  })

  it('takes the next page when there is no other file, and gives the page back at the end', async () => {
    const pane = await menu(['P', 'Q'])
    await vi.waitFor(() => { expect(pane.find('[data-compare]').exists()).toBe(true) })
    await flushPromises()
    expect([pane.findAll('.compare__title').map((one) => one.text()), pane.get('.work-pictures__all').attributes('inert')]).toEqual([['P.jpg', 'Q.jpg'], 'true'])
    await press(pane, '[data-compare-end]')
    expect([pane.find('[data-compare]').exists(), pane.get('.work-pictures__all').attributes('inert'), document.activeElement]).toEqual([false, 'false', pane.get('[data-page-menu]').element])
  })

  it('says that there is no other picture', async () => {
    const say = vi.fn()
    vi.stubGlobal('prksAlertMessage', say)
    const pane = await menu(['R'])
    await vi.waitFor(() => { expect(say).toHaveBeenCalledWith('There is no other picture yet. Add a page, or a file with pictures.', 'Compare with another picture') })
    expect(pane.find('[data-compare]').exists()).toBe(false)
  })

  it('says that the list of files did not come, and still compares the pages of this file', async () => {
    const say = vi.fn()
    vi.stubGlobal('prksAlertMessage', say)
    vi.stubGlobal('prksOfflineWorksBrowseFetch', async () => ({ value: null }))
    const alone = await menu(['K'])
    await vi.waitFor(() => { expect(say).toHaveBeenCalledOnce() })
    expect([say.mock.lastCall![0], alone.find('[data-compare]').exists()]).toEqual(['PRKS could not get the list of your other files. Check the connection.', false])
    const pane = await menu(['L', 'M'])
    await vi.waitFor(() => { expect(pane.find('[data-compare]').exists()).toBe(true) })
  })

  it('takes the page beside the open one as they are after the choice', async () => {
    let answer = (_: unknown) => {}
    vi.stubGlobal('prksOfflineWorksBrowseFetch', () => new Promise((resolve) => { answer = resolve }))
    const pane = await menu(['F', 'G', 'H'])
    await pane.get('[data-picture-view]').trigger('keydown', { key: 'PageDown' })
    putPages('W-FGH', [page('F'), page('G')])
    answer({ value: [] })
    await vi.waitFor(() => { expect(pane.find('[data-compare]').exists()).toBe(true) })
    expect(pane.findAll('.compare__title').map((one) => one.text())).toEqual(['G.jpg', 'F.jpg'])
  })

  it('opens nothing over another page when the pane closed meanwhile', async () => {
    const [say, pick] = [vi.fn(), vi.fn()]
    vi.stubGlobal('prksAlertMessage', say)
    vi.stubGlobal('prksOpenResearchPicker', pick)
    for (const value of [[], [{ id: 'W-Z', title: 'Plan of 1841', source_kind: 'pictures' }]]) {
      let answer = (_: unknown) => {}
      vi.stubGlobal('prksOfflineWorksBrowseFetch', () => new Promise((resolve) => { answer = resolve }))
      const pane = await menu([`T${value.length}`])
      pane.unmount()
      answer({ value })
      await flushPromises()
      await new Promise((resolve) => { setTimeout(resolve) })
    }
    expect([say.mock.calls, pick.mock.calls]).toEqual([[], []])
  })

  it('opens the choice that came last, and none after a link of the file', async () => {
    vi.stubGlobal('prksOfflineWorksBrowseFetch', async () => ({ value: ['W-Y', 'W-Z'].map((id) => ({ id, title: id, source_kind: 'pictures' })) }))
    const answers: Record<string, () => void> = {}
    vi.stubGlobal('prksRecordPreview', (_kind: string, id: string) => new Promise((resolve) => { answers[id] = () => { resolve({ record: { id, pictures: [page(id)] }, gone: false }) } }))
    let next = 'W-Y'
    vi.stubGlobal('prksOpenResearchPicker', (options: { onPick: (id: string, type: string) => void }) => { options.onPick(next, 'work') })
    const pane = await menu(['1'])
    const again = async (id: string) => {
      next = id
      await press(pane, '[data-page-menu]')
      document.querySelector<HTMLElement>('[data-page-action="compare"]')!.click()
      await vi.waitFor(() => { expect(answers[id]).toBeDefined() })
    }
    await vi.waitFor(() => { expect(answers['W-Y']).toBeDefined() })
    await again('W-Z')
    answers['W-Z']!()
    await flushPromises()
    answers['W-Y']!()
    await flushPromises()
    expect(pane.findAll('.compare__title').map((one) => one.text())).toEqual([expect.any(String), 'W-Z'])
    await press(pane, '[data-compare-end]')
    delete answers['W-Y']
    await again('W-Y')
    putInTab(pane.element, 'W-1')
    const link = document.createElement('a')
    link.setAttribute('href', '#/works/W-1')
    link.dataset.prksPlace = 'page=1'
    expect(followPlaceLink(link, 't')).toBe('shown')
    answers['W-Y']!()
    await flushPromises()
    expect(pane.find('[data-compare]').exists()).toBe(false)
  })

  it('says so when this device does not have the other file', async () => {
    const say = vi.fn()
    vi.stubGlobal('prksAlertMessage', say)
    vi.stubGlobal('prksOfflineWorksBrowseFetch', async () => ({ value: [{ id: 'W-Z', title: 'Plan of 1841', source_kind: 'pictures' }] }))
    vi.stubGlobal('prksOpenResearchPicker', (options: { items: () => { id: string }[]; onPick: (id: string, type: string) => void }) => { options.onPick('W-Z', 'work') })
    const pane = await menu(['U'])
    await vi.waitFor(() => { expect(say.mock.lastCall?.[0]).toContain('could not get the other file') })
    expect(pane.find('[data-compare]').exists()).toBe(false)
  })

  it('opens another file with pictures', async () => {
    vi.stubGlobal('prksOfflineWorksBrowseFetch', async () => ({ value: [{ id: 'W-S', title: 'Chart', source_kind: 'pictures' }, { id: 'W-Z', title: 'Plan of 1841', source_kind: 'pictures' }, { id: 'W-V', title: 'Film', source_kind: 'video' }] }))
    const region = { id: `RG-${'A'.repeat(32)}`, number: 1, shape: 'rect', points: [0.1, 0.2, 0.3, 0.4], color: '#ffcd45', name: '', comment: '', revision: 1, links: [], same: [] } as unknown as PicturePage['regions'][number]
    works = { 'W-Z': { id: 'W-Z', pictures: [page('Y'), page('Z'), { ...page('X'), regions: [region] }] } }
    let offered: { id: string }[] = []
    vi.stubGlobal('prksOpenResearchPicker', (options: { items: () => { id: string }[]; onPick: (id: string, type: string) => void }) => {
      offered = options.items()
      options.onPick(offered[0]!.id, 'work')
    })
    const pane = await menu(['S'])
    await vi.waitFor(() => { expect(pane.find('[data-compare]').exists()).toBe(true) })
    expect([offered.map(({ id }) => id), pane.findAll('.compare__title').map((one) => one.text())]).toEqual([['W-Z'], ['Chart', 'Plan of 1841']])
    putInTab(pane.element, 'W-S')
    await press(pane, '[data-compare-side="1"] [data-compare-next]')
    expect(openPlaces('t')).toEqual([
      { workId: 'W-S', title: '', place: { kind: 'page', page: 1 }, label: 'page 1', icon: 'file' },
      { workId: 'W-Z', title: 'Plan of 1841', place: { kind: 'page', page: 2 }, label: 'page 2', icon: 'file' },
    ])

    vi.stubGlobal('requestAnimationFrame', (run: () => void) => { run() })
    const say = vi.fn()
    vi.stubGlobal('prksAlertMessage', say)
    const follow = async (id: string, place: string) => {
      const link = document.createElement('a')
      link.setAttribute('href', `#/works/${id}`)
      link.dataset.prksPlace = place
      const went = followPlaceLink(link, 't')
      await flushPromises()
      return went
    }
    const second = views.find(({ open: opened }) => opened.mock.lastCall?.[0] === 'Z')!
    const workspace = pane.element.parentElement!
    workspace.classList.add('work-workspace')
    const revealed = vi.fn()
    workspace.addEventListener('prks:work-pdf-reveal', revealed)
    expect(await follow('W-Z', `page=3&region=${region.id}`)).toBe('shown')
    expect(revealed).toHaveBeenCalledOnce()
    expect(second.open.mock.lastCall![0]).toBe('X')
    second.on.placed(at(1))
    expect(second.show.mock.calls).toEqual([[{ left: 0.1, top: 0.2, right: 0.3, bottom: 0.4 }]])
    expect(say).not.toHaveBeenCalled()
    expect(await follow('W-Z', 'page=9')).toBe('shown')
    expect([say.mock.calls.length, pane.find('[data-compare]').exists()]).toEqual([1, true])
    expect(await follow('W-Z', `tour=PT-${'A'.repeat(32)}`)).not.toBe('shown')
    expect([await follow('W-S', 'page=1'), pane.find('[data-compare]').exists()]).toEqual(['shown', false])
  })
})
