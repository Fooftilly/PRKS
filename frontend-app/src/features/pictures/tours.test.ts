import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PicturePage, PictureTour, PictureTours, TourStep } from '../../api/pictures'
import { readOnly } from '../library-role/role'
import { followPlaceLink, openPlaces } from '../places/open'
import type { SourcePlace } from '../places/place'
import { picturesOfWork, putPages } from './pages'
import { takeTours } from './tours'
import LibrarySearch from './LibrarySearch.vue'
import PageRegions from './PageRegions.vue'
import type { PictureViewEvents } from './viewer'
import WorkPicturesPane from './WorkPicturesPane.vue'

enableAutoUnmount(afterEach)

/** What the page's sign-in scope tells its listeners; set before the import that listens. */
const scope = vi.hoisted(() => {
  const listeners: ((event: { type?: string }) => void)[] = []
  window.prksBrowserScope = { subscribe: (listener) => { listeners.push(listener); return () => {} } }
  return { tell: (type: string) => { for (const listener of listeners) listener({ type }) } }
})

const view = { open: vi.fn(), clear: vi.fn(), turn: vi.fn(), zoomBy: vi.fn(), fullSize: vi.fn(), fit: vi.fn(), move: vi.fn(), show: vi.fn(), fill: vi.fn(), destroy: vi.fn() }
let tell: PictureViewEvents
vi.mock('./viewer', () => ({ MOST_ZOOM: 8, pictureView: async (_host: HTMLElement, on: PictureViewEvents) => { tell = on; return view } }))

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const page = (id: string): PicturePage => ({ asset_id: id, url: `/api/assets/${id}/content?v=1`, name: `${id}.jpg`, format: 'jpg', byte_size: 9, turn: 0, may_keep: false, changed: 1, regions: [], transcription_revision: 0 })
const ID = `PT-${'A'.repeat(32)}`
const step = (asset_id: string, title: string, over: Partial<TourStep> = {}): TourStep => ({ asset_id, box: [0.1, 0.2, 0.5, 0.4], title, note: '', ...over })
const tour = (steps: TourStep[], over: Partial<PictureTour> = {}): PictureTour => ({ id: ID, title: 'Two lists', steps, revision: 1, ...over })

interface Asked { method: string; path: string; query: string; body: { title: string; steps: TourStep[]; revision: number | null } }
let asked: Asked[]
let kept: PictureTours
let answer: (one: Asked) => Response | null
let number = 0

beforeEach(() => {
  asked = []
  answer = () => null
  readOnly.value = false
  Object.values(view).forEach((one) => one.mockClear())
  vi.stubGlobal('prksConfirmUnsavedRouteLeave', vi.fn(async () => true))
  vi.stubGlobal('prksConfirmDestructive', vi.fn(async () => true))
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const [path = '', query = ''] = String(url).split('?')
    if (path.endsWith('/picture')) return json({ width: 1800, height: 2400, tile: 512, tile_height: 512, scales: [1, 2, 4, 8], frames: 1, place: 'none', has_copy: false })
    const one = { method: init.method ?? 'GET', path, query, body: typeof init.body === 'string' ? JSON.parse(init.body) as Asked['body'] : {} as Asked['body'] }
    if (!path.includes('/tours/')) return json({ transcriptions: [] })
    asked.push(one)
    const own = answer(one)
    if (own) return own
    const id = path.split('/').at(-1)!
    const others = kept.tours.filter((other) => other.id !== id)
    kept = { changes: kept.changes + 1, tours: one.method === 'DELETE' ? others : [...others, { id, title: one.body.title, steps: one.body.steps, revision: (one.body.revision ?? 0) + 1 }] }
    return json(kept)
  })
})
afterEach(() => { vi.unstubAllGlobals() })

/** The picture is 100 pixels wide and 200 high, and the pane shows a quarter of it. */
const placed = async () => {
  tell.placed({ a: 100, b: 0, c: 0, d: 200, e: -10, f: -40 })
  await flushPromises()
}
const library = { manifest_url: 'https://library.example/m', holder: '', rights_url: '', rights_note: '', homepage: '', may_search: true, left_out: 0 }
async function open(tours: PictureTour[] = [], place: SourcePlace | null = null, atLibrary = false) {
  const workId = `W-T${++number}`
  kept = { tours, changes: 1 }
  const pictures = picturesOfWork({ id: workId, pictures: ['A', 'B'].map(page), picture_tours: kept, ...(atLibrary ? { pictures_from: library } : {}) })!
  const pane = mount(WorkPicturesPane, { attachTo: document.body, props: { workId, title: 'Letters', pictures, place } })
  Object.defineProperties(pane.get('[data-picture-view]').element, { clientWidth: { value: 50 }, clientHeight: { value: 100 } })
  await flushPromises()
  await placed()
  return pane
}
type Pane = Awaited<ReturnType<typeof open>>
const press = async (pane: Pane, selector: string) => {
  await pane.get(selector).trigger('click')
  await flushPromises()
}
const fill = async (pane: Pane, title: string, note?: string) => {
  await pane.get('[data-tour-title]').setValue(title)
  if (note !== undefined) await pane.get('[data-tour-note]').setValue(note)
  await pane.get('[data-tour-form]').trigger('submit')
  await flushPromises()
}
const steps = (pane: Pane) => pane.findAll('[data-step]').map((one) => one.text())
const now = (pane: Pane) => pane.get('[data-tour-now]').text()
const current = (pane: Pane) => pane.get('[data-page][aria-current="page"]').attributes('data-page')
const alert = (pane: Pane) => pane.get('[data-tours] [role="alert"]').text()

describe('a tour through pictures', () => {
  it('is made from the views of the user', async () => {
    const pane = await open()
    await press(pane, '[data-panel]')
    await press(pane, '[data-tour-new]')
    expect(document.activeElement).toBe(pane.get('[data-tour-title]').element)
    await fill(pane, 'Two lists')
    expect(asked[0]!.body).toEqual({ title: 'Two lists', steps: [], revision: null })
    expect([asked[0]!.path.split('/').at(-1), pane.find('[data-tour-start]').exists()]).toEqual([expect.stringMatching(/^PT-[0-9A-F]{32}$/), false])
    await press(pane, '[data-tour-add]')
    // The view of the moment when the user asked for it.
    tell.placed({ a: 100, b: 0, c: 0, d: 200, e: 0, f: 0 })
    await fill(pane, ' Left  column ', 'Names\nand sums')
    expect(asked[1]!.body).toEqual({ title: 'Two lists', revision: 1, steps: [{ asset_id: 'A', box: [0.1, 0.2, 0.6, 0.7], title: 'Left column', note: 'Names\nand sums' }] })
    expect(steps(pane)).toEqual(['1Left columnNames\nand sumsPage 1'])
    expect(document.activeElement).toBe(pane.get('[data-tour-add]').element)
  })

  it('runs with the arrow keys, over the pages, and Escape ends it', async () => {
    const pane = await open([tour([step('A', 'One'), step('B', 'Two', { note: 'Sums' }), step('X', 'Gone')])])
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-tour-start]')
    const card = pane.get('[data-tour-card]')
    expect([document.activeElement, now(pane)]).toEqual([card.element, 'Step 1 of 3'])
    expect(view.fill).toHaveBeenLastCalledWith({ left: 0.1, top: 0.2, right: 0.5, bottom: 0.4 })
    await card.trigger('keydown', { key: 'ArrowLeft' })
    expect(now(pane)).toBe('Step 1 of 3')
    await card.trigger('keydown', { key: 'ArrowRight' })
    await flushPromises()
    await placed()
    await new Promise(requestAnimationFrame)
    expect([now(pane), current(pane), view.fill.mock.lastCall]).toEqual(['Step 2 of 3', 'B', [{ left: 0.1, top: 0.2, right: 0.5, bottom: 0.4 }, true]])
    expect(pane.get('[data-step][aria-current="step"]').text()).toContain('Two')
    await press(pane, '[data-tour-next]')
    expect([now(pane), current(pane), pane.find('[data-tour-gone]').exists(), pane.get('[data-tour-next]').text()]).toEqual(['Step 3 of 3', 'B', true, 'Finish'])
    await pane.get('[data-picture-view]').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect([pane.find('[data-tour-card]').exists(), document.activeElement]).toEqual([false, pane.get('[data-tour-start]').element])
    expect(view.move).not.toHaveBeenCalled()
  })

  it('goes on from the step that the user chooses in the list', async () => {
    const other = 'PT-' + '9'.repeat(32)
    const pane = await open([tour([step('A', 'One'), step('A', 'Two'), step('A', 'Three')]), { ...tour([step('B', 'Four')]), id: other }])
    await press(pane, '[data-panel]')
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-step]')
    expect(pane.find('[data-tour-card]').exists()).toBe(false)
    await press(pane, '[data-tour-start]')
    await pane.findAll('[data-step]')[2]!.trigger('click')
    expect([now(pane), pane.get('[data-step][aria-current="step"]').text()]).toEqual(['Step 3 of 3', expect.stringContaining('Three')])
    await press(pane, `[data-tour="${other}"]`)
    await pane.findAll('[data-step]').at(-1)!.trigger('click')
    await flushPromises()
    expect([now(pane), current(pane)]).toEqual(['Step 1 of 1', 'B'])
  })

  it('ends when the user opens another page than that of the step', async () => {
    const pane = await open([tour([step('A', 'One'), step('A', 'Two')])])
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-tour-start]')
    await press(pane, '[data-tour-next]')
    expect(now(pane)).toBe('Step 2 of 2')
    await pane.get('[data-picture-view]').trigger('keydown', { key: 'PageDown' })
    await flushPromises()
    expect([current(pane), pane.find('[data-tour-card]').exists()]).toEqual(['B', false])
  })

  it('shows the whole page that the user opens before the page of the step came', async () => {
    const pane = await open([tour([step('A', 'One'), step('B', 'Two')])])
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-tour-start]')
    await new Promise(requestAnimationFrame)
    view.fill.mockClear()
    await press(pane, '[data-tour-next]')
    await press(pane, '[data-page="A"]')
    await placed()
    await new Promise(requestAnimationFrame)
    expect([current(pane), pane.find('[data-tour-card]').exists(), view.fill.mock.calls]).toEqual(['A', false, []])
  })

  it.each(['a region', 'a hit of the search at the library'])('ends when the user opens %s on the page of its step', async (what) => {
    const pane = await open([tour([step('A', 'One'), step('A', 'Two')])], null, true)
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-tour-start]')
    expect(now(pane)).toBe('Step 1 of 2')
    view.show.mockClear()
    if (what === 'a region') pane.getComponent(PageRegions).vm.$emit('show', { id: 'RG-1', shape: 'rect', points: [0.6, 0.6, 0.8, 0.8] })
    else pane.getComponent(LibrarySearch).vm.$emit('show', { asset_id: 'A', box: [0.6, 0.6, 0.8, 0.8] })
    await flushPromises()
    expect(pane.find('[data-tour-card]').exists()).toBe(false)
    expect(view.show).toHaveBeenCalledWith({ left: 0.6, top: 0.6, right: 0.8, bottom: 0.8 })
  })

  it('gives the focus to the card at each start', async () => {
    const other = `PT-${'B'.repeat(32)}`
    const pane = await open([tour([step('A', 'One')]), tour([step('A', 'First')], { id: other, title: 'Hands' })])
    for (const id of [ID, other]) {
      await press(pane, `[data-tour="${id}"]`)
      pane.get<HTMLElement>('[data-tour-start]').element.focus()
      await press(pane, '[data-tour-start]')
      expect(document.activeElement).toBe(pane.get('[data-tour-card]').element)
    }
    expect(pane.get('[data-tour-card]').text()).toContain('First')
  })

  it('ends when a link opens a tour without steps', async () => {
    const other = `PT-${'B'.repeat(32)}`
    const pane = await open([tour([step('A', 'One')]), tour([], { id: other, title: 'Hands' })])
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-tour-start]')
    const root = document.createElement('div')
    root.getClientRects = () => [{}] as unknown as DOMRectList
    pane.element.before(root)
    root.append(pane.element)
    vi.stubGlobal('prksForEachLiveTabContext', (run: (owner: unknown) => void) => { run({ root, tabId: 't', getEntity: () => ({ id: pane.props('workId') }), getResource: () => null }) })
    const link = document.createElement('a')
    link.setAttribute('href', `#/works/${pane.props('workId')}`)
    link.dataset.prksPlace = `tour=${other}`
    expect(followPlaceLink(link, 't')).toBe('shown')
    await flushPromises()
    expect(pane.find('[data-tour-card]').exists()).toBe(false)
    expect(pane.get(`[data-tour="${other}"]`).attributes('aria-expanded')).toBe('true')
  })

  it.each([
    ['is saved in PRKS', (workId: string) => { putPages(workId, [{ ...page('A'), url: '/api/assets/A/content?v=2', changed: 2 }, { ...page('B'), changed: 2 }]) }],
    ['is turned', (workId: string) => { putPages(workId, [{ ...page('A'), turn: 90, changed: 2 }, { ...page('B'), changed: 2 }]) }],
    ['did not come and is asked for again', () => { tell.failed() }],
  ] as [string, (workId: string) => void][])('keeps the part of its step when the picture %s', async (_name, change) => {
    const pane = await open([tour([step('A', 'One')])])
    vi.stubGlobal('requestAnimationFrame', (run: () => void) => { run() })
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-tour-start]')
    await placed()
    view.fill.mockClear()
    change(`W-T${number}`)
    await flushPromises()
    if (pane.find('.work-pictures__problem button').exists()) await press(pane, '.work-pictures__problem button')
    await placed()
    expect(view.fill.mock.calls).toEqual([[{ left: 0.1, top: 0.2, right: 0.5, bottom: 0.4 }, true]])
  })

  it('changes, moves and deletes steps', async () => {
    const pane = await open([tour([step('A', 'One'), step('B', 'Two')])])
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-step-at="1"] [data-step-earlier]')
    expect(asked[0]!.body.steps.map((one) => one.title)).toEqual(['Two', 'One'])
    await press(pane, '[data-step-at="0"] [data-step-edit]')
    await press(pane, '[data-tour-view]')
    await fill(pane, 'Two again')
    expect(asked[1]!.body.steps).toEqual([{ asset_id: 'A', box: [0.1, 0.2, 0.6, 0.7], title: 'Two again', note: '' }, step('A', 'One')])
    await press(pane, '[data-step-at="1"] [data-step-delete]')
    expect(steps(pane)).toEqual(['1Two againPage 1'])
    await press(pane, '[data-tour-delete]')
    expect([asked.at(-1)!.method, asked.at(-1)!.query, pane.find('[data-tour]').exists()]).toEqual(['DELETE', 'revision=4', false])
  })

  it('keeps what the user typed when somebody changed the tour first', async () => {
    const pane = await open([tour([step('A', 'One'), step('B', 'Two')])])
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-step-at="1"] [data-step-edit]')
    const theirs = tour([step('B', 'Two'), step('A', 'Theirs')], { revision: 2 })
    answer = () => json({ error: 'The tour changed.', code: 'TOUR_CHANGED', tours: [theirs], changes: 2 }, 409)
    await fill(pane, 'Mine')
    expect(alert(pane)).toBe('Somebody changed this tour meanwhile. Check it and save again.')
    kept = { tours: [theirs], changes: 2 }
    answer = () => null
    await fill(pane, 'Mine')
    // It is the same step, which has another place now.
    expect([asked.at(-1)!.body.revision, asked.at(-1)!.body.steps.map((one) => one.title)]).toEqual([2, ['Mine', 'Theirs']])
  })

  it('keeps the typed step when a backup was restored before the answer of the save', async () => {
    const pane = await open([tour([])])
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-tour-add]')
    let respond: () => void = () => {}
    answer = ({ body }) => new Promise<Response>((resolve) => {
      respond = () => resolve(json({ tours: [tour(body.steps, { revision: 2 })], changes: 2 }))
    }) as never
    await fill(pane, 'One')
    scope.tell('epoch')
    respond()
    await flushPromises()
    expect(alert(pane)).toBe('PRKS could not save the tour. Check the connection and try again.')
  })

  it('does not add a step twice when the answer to the first request was lost', async () => {
    const pane = await open([tour([])])
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-tour-add]')
    let taken: TourStep[] = []
    answer = ({ body }) => { taken = body.steps; throw new TypeError('offline') }
    await fill(pane, 'One')
    expect(alert(pane)).toBe('PRKS could not save the tour. Check the connection and try again.')
    answer = () => json({ error: 'The tour changed.', code: 'TOUR_CHANGED', tours: [tour(taken, { revision: 2 })], changes: 2 }, 409)
    await fill(pane, 'One more')
    answer = () => null
    await fill(pane, 'One more')
    expect(asked.at(-1)!.body.steps.map((one) => one.title)).toEqual(['One more'])
  })

  it.each([
    ['got no answer', () => { throw new TypeError('offline') }, 1],
    ['was refused', () => json({ error: 'The title is too long.' }, 400), 0],
  ])('does not trust the copy on the device after a save that %s', async (_name, next, times) => {
    const pane = await open([tour([])])
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-tour-add]')
    const marked = vi.fn()
    vi.stubGlobal('prksOfflineMarkEntityChanged', marked)
    answer = next
    await fill(pane, 'One')
    expect(marked.mock.calls).toEqual(Array.from({ length: times }, () => ['work', pane.props().workId, { refill: true }]))
  })

  it('asks before it forgets a name that was put back after a save without an answer', async () => {
    const ask = vi.fn(async () => false)
    vi.stubGlobal('prksConfirmUnsavedRouteLeave', ask)
    const pane = await open([tour([])])
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-tour-edit]')
    answer = () => { throw new TypeError('offline') }
    await fill(pane, 'Theirs')
    await pane.get('[data-tour-title]').setValue('Two lists')
    await pane.get('[data-tour-form]').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect([ask.mock.calls.length, pane.find('[data-tour-title]').exists()]).toEqual([1, true])
  })

  it('leaves an equal step alone when a new one was not saved the first time', async () => {
    const pane = await open([tour([step('A', 'One', { box: [0.1, 0.2, 0.6, 0.7] })])])
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-tour-add]')
    answer = () => { throw new TypeError('offline') }
    await fill(pane, 'One')
    answer = () => null
    await fill(pane, 'Two')
    expect(asked.at(-1)!.body.steps.map((one) => one.title)).toEqual(['One', 'Two'])
  })

  it('leaves the equal step of somebody else alone when the server refused the own one', async () => {
    const pane = await open([tour([step('A', 'One')])])
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-tour-add]')
    answer = ({ body }) => {
      kept = { tours: [tour([step('A', 'Theirs'), body.steps[1]!], { revision: 2 })], changes: 2 }
      return json({ error: 'The tour changed.', code: 'TOUR_CHANGED', ...kept }, 409)
    }
    await fill(pane, 'Two')
    answer = () => null
    await fill(pane, 'Mine')
    expect(asked.at(-1)!.body.steps.map((one) => one.title)).toEqual(['Theirs', 'Two', 'Mine'])
  })

  it('tells that a move failed while the form of another tour is closed', async () => {
    const other = `PT-${'B'.repeat(32)}`
    const pane = await open([tour([step('A', 'One')]), tour([step('A', 'One'), step('B', 'Two')], { id: other })])
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-step-at="0"] [data-step-edit]')
    await pane.get('[data-tour-title]').setValue('Draft')
    await press(pane, `[data-tour="${other}"]`)
    answer = () => { throw new TypeError('offline') }
    await press(pane, '[data-step-at="0"] [data-step-later]')
    expect(alert(pane)).toBe('PRKS could not save the tour. Check the connection and try again.')
    await press(pane, `[data-tour="${ID}"]`)
    expect((pane.get('[data-tour-title]').element as HTMLInputElement).value).toBe('Draft')
    expect(pane.find('[role="alert"]').exists()).toBe(false)
  })

  it('never takes an equal step for the one of the form', async () => {
    const [one, two] = [step('A', 'One'), step('B', 'Two')]
    const pane = await open([tour([one, two, one])])
    const change = (next: TourStep[], revision: number) => {
      kept = { tours: [tour(next, { revision })], changes: revision }
      takeTours(pane.props('workId'), kept)
    }
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-step-at="2"] [data-step-edit]')
    change([one, two, one], 2)
    await fill(pane, 'Mine')
    expect(asked.at(-1)!.body.steps.map(({ title }) => title)).toEqual(['One', 'Two', 'Mine'])
    change([one, two, one], 5)
    await flushPromises()
    await press(pane, '[data-step-at="0"] [data-step-edit]')
    change([two, one], 6)
    const before = asked.length
    await fill(pane, 'Mine')
    expect([asked.length, alert(pane)]).toEqual([before, expect.stringContaining('deleted')])
  })

  it('touches no step when somebody put an equal one into the tour', async () => {
    const [one, two] = [step('A', 'One'), step('B', 'Two')]
    const pane = await open([tour([two, one])])
    const change = (next: TourStep[], revision: number) => {
      kept = { tours: [tour(next, { revision })], changes: revision }
      takeTours(pane.props('workId'), kept)
    }
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-step-at="1"] [data-step-edit]')
    change([one, two, one], 2)
    await fill(pane, 'Mine')
    expect([asked, alert(pane)]).toEqual([[], expect.stringContaining('meanwhile')])
    expect((pane.get('[data-tour-title]').element as HTMLInputElement).value).toBe('Mine')
    await fill(pane, 'Mine')
    expect(asked.at(-1)!.body.steps.map(({ title }) => title)).toEqual(['One', 'Two', 'One', 'Mine'])

    change([two, one], 5)
    await flushPromises()
    vi.stubGlobal('prksConfirmDestructive', async () => {
      change([two, step('A', 'Renamed')], 6)
      return true
    })
    const before = asked.length
    await press(pane, '[data-step-at="1"] [data-step-delete]')
    expect([asked.length, alert(pane)]).toEqual([before, expect.stringContaining('Nothing was deleted')])
  })

  it('leaves the view alone when the tour ends before the picture is ready', async () => {
    const pane = await open([tour([step('B', 'One'), step('B', 'Two', { box: [0.5, 0.5, 0.9, 0.9] })])])
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-tour-start]')
    await pane.get('[data-tour-card]').trigger('keydown', { key: 'Escape' })
    await placed()
    await new Promise(requestAnimationFrame)
    expect([current(pane), view.fill.mock.calls]).toEqual(['B', []])
  })

  it('shows the newest step when the first one still waits for the picture', async () => {
    const frames: (() => void)[] = []
    vi.stubGlobal('requestAnimationFrame', (run: () => void) => frames.push(run))
    const pane = await open([tour([step('B', 'One'), step('B', 'Two', { box: [0.5, 0.5, 0.9, 0.9] })])])
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-tour-start]')
    await placed()
    await press(pane, '[data-tour-next]')
    for (const run of frames) run()
    expect(view.fill.mock.calls).toEqual([[{ left: 0.5, top: 0.5, right: 0.9, bottom: 0.9 }]])
  })

  it('tells a name that another pane gave the tour, before it is replaced', async () => {
    const pane = await open([tour([])])
    const workId = pane.props('workId')
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-tour-edit]')
    kept = { tours: [tour([], { title: 'Theirs', revision: 2 })], changes: 2 }
    takeTours(workId, kept)
    await fill(pane, 'Mine')
    expect([asked, alert(pane)]).toEqual([[], 'Somebody named this tour “Theirs” meanwhile. Save again to use your name.'])
    await fill(pane, 'Mine')
    expect([asked.at(-1)!.body, pane.get(`[data-tour="${ID}"]`).text()]).toEqual([expect.objectContaining({ title: 'Mine', revision: 2 }), expect.stringContaining('Mine')])
  })

  it('finds a step again that the server kept with fewer digits', async () => {
    const pane = await open([tour([])])
    await press(pane, `[data-tour="${ID}"]`)
    tell.placed({ a: 90, b: 0, c: 0, d: 110, e: -7, f: -13 })
    await press(pane, '[data-tour-add]')
    let taken: TourStep[] = []
    answer = ({ body }) => { taken = body.steps; return json({ error: 'No answer' }, 500) }
    await fill(pane, 'Seal')
    expect(taken[0]!.box.every((part) => String(part).length <= 7)).toBe(true)
    kept = { tours: [tour(taken, { revision: 2 })], changes: 2 }
    answer = () => json({ error: 'The tour changed.', code: 'TOUR_CHANGED', ...kept }, 409)
    await fill(pane, 'Broken seal')
    answer = () => null
    await fill(pane, 'Broken seal')
    expect(asked.at(-1)!.body.steps.map(({ title }: TourStep) => title)).toEqual(['Broken seal'])
  })

  it('shows the picture of the step when somebody moves the steps of a tour that runs', async () => {
    const steps = [step('A', 'One'), step('B', 'Two')]
    const pane = await open([tour(steps)])
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-tour-start]')
    expect(current(pane)).toBe('A')
    takeTours(pane.props('workId'), { tours: [tour([...steps].reverse(), { revision: 2 })], changes: 2 })
    await flushPromises()
    expect([now(pane), current(pane)]).toEqual(['Step 1 of 2', 'B'])
  })

  it('keeps the focus in the list when the last step is deleted', async () => {
    const pane = await open([tour([step('A', 'One'), step('B', 'Two')])])
    vi.stubGlobal('prksConfirmDestructive', async () => true)
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-step-at="1"] [data-step-delete]')
    expect(document.activeElement).toBe(pane.get('[data-step-at="0"] [data-step]').element)
    await press(pane, '[data-step-at="0"] [data-step-delete]')
    expect(document.activeElement).toBe(pane.get('[data-tour-add]').element)
  })

  it('shows the tours of a restored backup, although they are older', () => {
    const workId = `W-T${++number}`
    const shown = takeTours(workId, { tours: [], changes: 5 })
    takeTours(workId, { tours: [tour([])], changes: 4 })
    scope.tell('role')
    expect(shown.tours).toEqual([])
    scope.tell('epoch')
    expect(shown.tours.map(({ id }) => id)).toEqual([ID])
    expect(takeTours(workId, { tours: [], changes: 2 }).tours).toEqual([])
  })

  it('leaves the text of a step to be copied when the tour is deleted, and asks before it goes', async () => {
    const pane = await open([tour([step('A', 'One')])])
    const workId = `W-T${number}`
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-step-edit]')
    await pane.get('[data-tour-note]').setValue('Long text')
    takeTours(workId, { tours: [], changes: 5 })
    await flushPromises()
    expect([alert(pane), pane.get<HTMLTextAreaElement>('[data-tour-note]').element.value]).toEqual(['Somebody deleted this tour meanwhile. Copy your text if you need it.', 'Long text'])
    // An answer that is older than the shown state changes nothing.
    takeTours(workId, { tours: [tour([])], changes: 4 })
    await flushPromises()
    expect(pane.find('[data-tour]').exists()).toBe(false)
    vi.mocked(window.prksConfirmUnsavedRouteLeave!).mockResolvedValueOnce(false)
    await pane.get('[data-tour-form]').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(pane.find('[data-tour-form]').exists()).toBe(true)
    await pane.get('[data-tour-form]').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(pane.find('[data-tour-form]').exists()).toBe(false)
  })

  it('does not make a deleted tour again from the form of its name', async () => {
    const pane = await open([tour([step('A', 'One')])])
    const gone = 'Somebody deleted this tour meanwhile. Copy your text if you need it.'
    await press(pane, `[data-tour="${ID}"]`)
    await press(pane, '[data-tour-edit]')
    await pane.get('[data-tour-title]').setValue('A long name')
    kept = { tours: [], changes: 5 }
    takeTours(`W-T${number}`, kept)
    await flushPromises()
    expect([alert(pane), pane.get<HTMLInputElement>('[data-tour-title]').element.value]).toEqual([gone, 'A long name'])
    await pane.get('[data-tour-form]').trigger('submit')
    await flushPromises()
    expect(asked).toEqual([])
  })

  it('says so when a new tour was kept without an answer and deleted before the second try', async () => {
    const pane = await open()
    await press(pane, '[data-panel]')
    await press(pane, '[data-tour-new]')
    answer = () => json({ error: 'No answer' }, 500)
    await fill(pane, 'Mine')
    answer = () => json({ error: 'Changed', code: 'TOUR_CHANGED', tours: [], changes: 7 }, 409)
    await fill(pane, 'Mine')
    expect([alert(pane), pane.get<HTMLInputElement>('[data-tour-title]').element.value]).toEqual(['Somebody deleted this tour meanwhile. Copy your text if you need it.', 'Mine'])
    expect(pane.find('[data-tour-form] [type="submit"]').exists()).toBe(false)
  })

  it('opens from a link in a note, puts its link into the notes, and tells when it is gone', async () => {
    const say = vi.fn()
    vi.stubGlobal('prksAlertMessage', say)
    const pane = await open([tour([step('B', 'One')])], { kind: 'tour', tour: ID })
    expect([now(pane), current(pane), say.mock.calls.length]).toEqual(['Step 1 of 1', 'B', 0])
    pane.element.getClientRects = () => [{}] as unknown as DOMRectList
    const root = document.createElement('div')
    root.getClientRects = pane.element.getClientRects
    pane.element.before(root)
    root.append(pane.element)
    vi.stubGlobal('prksForEachLiveTabContext', (run: (owner: unknown) => void) => { run({ root, tabId: 't', getEntity: () => ({ id: pane.props('workId') }), getResource: () => null }) })
    await press(pane, '[data-tour-end]')
    if (!pane.find('[data-tour-insert]').exists()) await press(pane, `[data-tour="${ID}"]`)
    let places: unknown = null
    vi.stubGlobal('prksInsertPlaceInNotes', () => { places = openPlaces('t') })
    await press(pane, '[data-tour-insert]')
    expect(places).toEqual([{ workId: pane.props('workId'), title: '', place: { kind: 'tour', tour: ID }, label: 'Two lists', icon: 'route' }])
    const link = document.createElement('a')
    link.setAttribute('href', `#/works/${pane.props('workId')}`)
    link.dataset.prksPlace = `tour=${ID}`
    expect(followPlaceLink(link, 't')).toBe('shown')
    await flushPromises()
    expect(now(pane)).toBe('Step 1 of 1')
    const region = { id: `PR-${'A'.repeat(32)}`, shape: 'rect', points: [0.1, 0.1, 0.3, 0.3], color: '', comment: '', name: '', number: 1, revision: 1, same: [], links: [] }
    putPages(pane.props('workId'), [page('A'), { ...page('B'), regions: [region] }] as unknown as PicturePage[])
    await flushPromises()
    await press(pane, '[data-region]')
    await press(pane, '[data-region-insert]')
    expect(places).toMatchObject([{ place: { kind: 'page', page: 2, region: region.id } }])
    expect(pane.find('[data-tour-card]').exists()).toBe(false)
    link.dataset.prksPlace = `tour=PT-${'B'.repeat(32)}`
    followPlaceLink(link, 't')
    await flushPromises()
    expect(say).toHaveBeenCalledWith('Somebody deleted the tour. PRKS opened the file.', 'a tour is not in this file')
    expect([current(pane), pane.find('[data-tour-card]').exists()]).toEqual(['A', false])
  })

  it('shows a Reader the tours without a change', async () => {
    readOnly.value = true
    const pane = await open([tour([step('A', 'One')])])
    await press(pane, `[data-tour="${ID}"]`)
    expect(pane.findAll('[data-tours] [data-prks-edit]')).toHaveLength(0)
    await press(pane, '[data-tour-start]')
    expect(now(pane)).toBe('Step 1 of 1')
  })
})
