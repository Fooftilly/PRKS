import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PicturePage } from '../../api/pictures'
import { readOnly } from '../library-role/role'
import { followPlaceLink, openPlaces } from '../places/open'
import { PAGES_MAX, picturesOf } from './add'
import { picturesOfWork, putPages } from './pages'
import type { PictureViewEvents } from './viewer'
import WorkPicturesPane from './WorkPicturesPane.vue'

enableAutoUnmount(afterEach)

/** What the page's sign-in scope tells its listeners; set before the import that listens. */
const scope = vi.hoisted(() => {
  const listeners: ((event: { type?: string }) => void)[] = []
  window.prksBrowserScope = { subscribe: (listener) => { listeners.push(listener); return () => {} } }
  return { tell: (type: string) => { for (const listener of listeners) listener({ type }) } }
})

const view = { open: vi.fn(), clear: vi.fn(), turn: vi.fn(), zoomBy: vi.fn(), fullSize: vi.fn(), fit: vi.fn(), move: vi.fn(), destroy: vi.fn() }
let tell: PictureViewEvents
vi.mock('./viewer', () => ({ pictureView: async (_host: HTMLElement, on: PictureViewEvents) => { tell = on; return view } }))

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const page = (id: string, over: Partial<PicturePage> = {}): PicturePage => ({ asset_id: id, url: `/api/assets/${id}/content?v=1`, name: `${id}.jpg`, format: 'jpg', byte_size: 9, turn: 0, placed: ++time, ...over })
interface Asked { method: string; path: string; query: string; body: Record<string, unknown> }
let asked: Asked[]
let answer: (one: Asked) => Response | null
let frames = 1
let number = 0
let time = 0

beforeEach(() => {
  asked = []
  frames = 1
  readOnly.value = false
  Object.values(view).forEach((one) => one.mockClear())
  answer = () => null
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const one = {
      method: init.method ?? 'GET', path: String(url).split('?')[0]!, query: String(url).split('?')[1] ?? '',
      body: typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {},
    }
    asked.push(one)
    return answer(one) ?? (one.path.endsWith('/picture') ? json({ width: 1800, height: 2400, tile: 512, levels: 4, frames })
      : one.path.endsWith('/pages') ? json({ pages: (one.body.pages as { asset_id: string; turn: 0 }[]).map((row) => page(row.asset_id, { turn: row.turn })) })
        : json({}))
  })
})
afterEach(() => { vi.unstubAllGlobals() })

async function show(ids = ['A', 'B', 'C'], place: { kind: 'page'; page: number } | null = null) {
  const workId = `W-${++number}`
  const pictures = picturesOfWork({ id: workId, pictures: ids.map((id) => page(id)) })!
  const pane = mount(WorkPicturesPane, { attachTo: document.body, props: { workId, pictures, place } })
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
    const pane = await show()
    await press(pane, '[data-turn-left]')
    expect(drop.mock.calls).toEqual([['work', pane.props('workId'), { refill: true }]])
    expect(arranged()).toEqual([{
      base: ['A', 'B', 'C'].map((id) => ({ asset_id: id, turn: 0 })),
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
    const beside = mount(WorkPicturesPane, { attachTo: document.body, props: { workId, pictures } })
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
    expect([...document.querySelectorAll('[data-page-action]')].map((one) => one.textContent)).toEqual(['Download the original'])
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
