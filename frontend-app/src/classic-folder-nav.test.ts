import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  answers, type ClassicContext, closeClassicPage, forgetQueueListeners, loadClassicPage, openClassicPage, page, queueChanged, render, requests,
  setReachable,
} from './test-support/classic-page'

interface Snapshot { status: string; rows: { id: string; title: string }[]; selectedId: string }

let ctx: ClassicContext
const navigate = vi.fn()

const row = (id: string, title: string, parent: string | null = null, children = 0) =>
  ({ id, title, description: '', parent_id: parent, child_count: children, work_count: 0 })
const folders = [row('F1', 'Surveys', null, 2), row('F2', 'Marsh', 'F1', 1), row('F3', 'Dunes', 'F1'), row('F4', 'Reeds', 'F2')]
const marsh = { id: 'F2', title: 'Marsh', parent: { id: 'F1', title: 'Surveys' } }
const store = () => page.prksSync.store as Record<string, (...args: unknown[]) => Promise<unknown>>
const rename = (title: string) => store().saveFolderFields!('F3', { title }, { title: { value: 'Dunes', revision: 1 } })

/** The band and the tree of the page of one folder. */
function mount(folder: { id: string; title: string } = marsh): HTMLElement {
  const main = ctx.root.appendChild(document.createElement('div'))
  main.innerHTML = `<div class="prks-folder-nav">${(page.prksFolderNavTriggerHtml as (...args: unknown[]) => string)(folder, null)}</div>
    <div data-prks-folder-detail-tree-host></div>`
  ctx.setEntity('folder', folder)
  ;(page.prksCommitFolderDetailSurface as (...args: unknown[]) => void)(ctx, folder, main)
  return main
}
const nearby = () => ctx.root.querySelector('[data-prks-role="folder-nav-nearby"]')!
const crumbs = () => ctx.root.querySelector('[data-prks-role="folder-nav-crumbs"]')!
const trigger = () => ctx.root.querySelector<HTMLButtonElement>('.prks-folder-nav__trigger')!
const picker = () => document.querySelector<HTMLElement>('.prks-folder-nav__panel')!
const tree = () => (ctx.root.querySelector('[data-prks-folder-detail-tree-host]') as unknown as { __prksFolderDetailTreeSnapshot?: Snapshot }).__prksFolderDetailTreeSnapshot
const titles = () => tree()?.rows.map(({ title }) => title)
const asked = () => requests.filter((path) => path === '/api/folders').length

beforeAll(async () => {
  await loadClassicPage()
  page.prksNavigate = navigate
  HTMLElement.prototype.scrollIntoView = () => {}
})
beforeEach(() => {
  ctx = openClassicPage()
  ;(page.prksFolderHierarchyNavResetForTests as () => void)()
  forgetQueueListeners()
  navigate.mockReset()
  answers.set('/api/folders', folders)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await closeClassicPage()
})

describe('the folder band', () => {
  it('shows the path and the folders near the open one, and opens them in its own tab', async () => {
    mount()
    expect(nearby().textContent).toContain('Loading')
    await vi.waitFor(() => expect(nearby().textContent).toContain('Dunes'))
    expect(crumbs().textContent).toContain('Surveys')
    expect(nearby().textContent).not.toContain('Reeds')
    nearby().querySelector<HTMLElement>('[data-prks-folder-nav-goto="F3"]')!.click()
    expect(navigate).toHaveBeenLastCalledWith('#/folders/F3', { tabId: 'main' })
    crumbs().querySelector<HTMLElement>('[data-prks-folder-nav-library]')!.click()
    expect(navigate).toHaveBeenLastCalledWith('#/folders', { tabId: 'main' })
  })

  it('shows a few folders of a full level, with what they hold, and leads to the others', async () => {
    const level = Array.from({ length: 20 }, (_, at) => ({ ...row('S' + at, 'Sibling ' + String(at).padStart(2, '0'), 'F1'), work_count: at === 0 ? 3 : 0 }))
    answers.set('/api/folders', [...folders, ...level])
    mount()
    const links = () => [...nearby().querySelectorAll<HTMLAnchorElement>('.prks-folder-tree__link')]
    await vi.waitFor(() => expect(links().map((link) => link.textContent)).toEqual(['Dunes', 'Sibling 003 files', 'Sibling 01']))
    expect(links()[0]!.getAttribute('href')).toBe('#/folders/F3')
    const more = nearby().querySelector('button')!
    expect(more.textContent).toBe('18 more in Browse hierarchy')
    more.click()
    await vi.waitFor(() => expect(picker().textContent).toContain('Sibling 19'))
    expect(trigger().getAttribute('aria-expanded')).toBe('true')
  })

  it('leaves a click with a modifier key to the browser', async () => {
    mount()
    await vi.waitFor(() => expect(nearby().textContent).toContain('Dunes'))
    nearby().querySelector('a')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }))
    expect(navigate).not.toHaveBeenCalled()
  })

  it('shortens the path above the parent only', async () => {
    mount({ id: 'F4', title: 'Reeds' })
    await vi.waitFor(() => expect(crumbs().querySelectorAll('button')).toHaveLength(3))
    const short = [...crumbs().querySelectorAll('.prks-folder-nav__crumb--shorten')]
    expect(short.map((crumb) => [crumb.textContent, crumb.getAttribute('title')])).toEqual([['Surveys', 'Surveys']])
    expect((nearby() as HTMLElement).hidden).toBe(true)
  })

  it.each(['error', 'unavailable'])('says so when the read ends in "%s", and not that there are no folders', async (end) => {
    const read = vi.spyOn(page as unknown as { prksOfflineListFetch: () => Promise<unknown> }, 'prksOfflineListFetch')
    if (end === 'error') read.mockRejectedValue(new Error('Refused'))
    else read.mockResolvedValue({ value: null, source: end, cachedAt: null })
    mount()
    await vi.waitFor(() => expect(nearby().textContent).toContain('Could not load'))
    expect(tree()).toMatchObject({ status: 'error', rows: [] })
    read.mockRestore()
    trigger().click()
    await vi.waitFor(() => expect(picker().querySelector('#prks-folder-nav-opt-retry')).not.toBeNull())
    picker().querySelector<HTMLElement>('#prks-folder-nav-opt-retry')!.click()
    await vi.waitFor(() => expect(picker().textContent).toContain('Dunes'))
    expect(nearby().textContent).toContain('Dunes')
  })

  it('leaves the band of a page that the user left as it was', async () => {
    let send!: (rows: unknown) => void
    answers.set('/api/folders', () => new Promise((resolve) => { send = resolve }))
    const left = mount()
    await vi.waitFor(() => expect(asked()).toBe(1))
    const before = left.innerHTML
    ctx.beginRoute({ name: 'recent' })
    send(folders)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(left.innerHTML).toBe(before)
    expect(tree()).toBeUndefined()
  })
})

describe('the hierarchy picker', () => {
  it('is a dialog with the search field outside its list', async () => {
    mount()
    expect(trigger().getAttribute('aria-haspopup')).toBe('dialog')
    trigger().click()
    await vi.waitFor(() => expect(picker().textContent).toContain('Dunes'))
    expect(trigger().getAttribute('aria-controls')).toBe(picker().id)
    expect(picker().getAttribute('role')).toBe('dialog')
    const list = picker().querySelector('[role="listbox"]')!
    const search = picker().querySelector('input')!
    expect(search.getAttribute('aria-controls')).toBe(list.id)
    expect(list.contains(search)).toBe(false)
    list.querySelector<HTMLElement>('[data-folder-id="F3"]')!.click()
    expect(navigate).toHaveBeenCalledWith('#/folders/F3', { tabId: 'main' })
  })

  it('closes when its own page is left, and stays when another page is', async () => {
    mount()
    const other = document.body.appendChild(document.createElement('div'))
    page.prksMountTabContext('other', other)
    const second = page.prksGetTabContext('other')
    ;(page.prksMountFolderHierarchyNav as (...args: unknown[]) => void)(second, marsh, other)
    trigger().click()
    await vi.waitFor(() => expect(picker().textContent).toContain('Dunes'))
    second.beginRoute({ name: 'recent' })
    expect(picker().hidden).toBe(false)
    ctx.beginRoute({ name: 'recent' })
    expect(picker().hidden).toBe(true)
  })
})

describe('the page of a folder', () => {
  it('shows the tree only when it is wide enough', () => {
    for (const [width, layout] of [[559, 'narrow'], [560, 'wide']] as const) {
      const root = document.body.appendChild(document.createElement('div'))
      vi.spyOn(root, 'clientWidth', 'get').mockReturnValue(width)
      ;(page.prksBindFolderDetailLayout as (root: HTMLElement, owner: ClassicContext) => void)(root, ctx)
      expect(root.dataset.prksFolderLayout).toBe(layout)
    }
  })

  it('moves only the selection of the tree when another folder opens in it', async () => {
    const main = mount()
    await vi.waitFor(() => expect(titles()).toContain('Dunes'))
    const { rows } = tree()!
    const dunes = { id: 'F3', title: 'Dunes' }
    ctx.setEntity('folder', dunes)
    ;(page.prksCommitFolderDetailSurface as (...args: unknown[]) => void)(ctx, dunes, main, { preserveFolderWorkspace: true })
    await vi.waitFor(() => expect(tree()!.selectedId).toBe('F3'))
    expect(tree()).toMatchObject({ status: 'ready', selectionOnly: true })
    expect(tree()!.rows).toBe(rows)
  })
})

describe('a folder change on this device', () => {
  it('fills the tree of the open folder again, and other changes do not', async () => {
    mount()
    await vi.waitFor(() => expect(titles()).toContain('Dunes'))
    const reads = asked()
    queueChanged()
    await rename('Shore')
    queueChanged()
    await vi.waitFor(() => expect(titles()).toContain('Shore'))
    expect(tree()).toMatchObject({ status: 'ready', selectedId: 'F2' })
    expect(asked()).toBeGreaterThan(reads)
    const shown = tree()
    const read = asked()
    queueChanged()
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(asked()).toBe(read)
    expect(tree()).toBe(shown)
  })

  it('does not keep folders that were read before the change', async () => {
    let send!: (rows: unknown) => void
    answers.set('/api/folders', () => new Promise((resolve) => { send = resolve }))
    const load = page.prksLoadFolderHierarchyCatalogue as (force: boolean) => Promise<{ title: string }[]>
    const old = load(false)
    await vi.waitFor(() => expect(asked()).toBe(1))
    queueChanged()
    await rename('Shore')
    queueChanged()
    await new Promise((resolve) => setTimeout(resolve, 5))
    send(folders)
    await old
    answers.set('/api/folders', [row('F9', 'Fens')])
    expect((await load(false)).map(({ title }) => title)).toEqual(['Fens'])
  })
})

it('a folder opened from another folder keeps the page and drops the messages of the last one', async () => {
  const detail = (id: string, title: string) => ({ id, title, description: '', private_notes: '', parent_id: null, parent: null, children: [], works: [], tags: [] })
  answers.set('/api/folders/F2', detail('F2', 'Marsh')).set('/api/folders/F3', detail('F3', 'Dunes'))
  const enter = vi.spyOn(page as unknown as { prksPlayPageEnterAnimation: () => void }, 'prksPlayPageEnterAnimation')
  const { host } = await render(ctx, '#/folders/F2')
  expect(enter).toHaveBeenCalledOnce()
  host.innerHTML = '<section data-prks-role="folder-detail"></section>'
  await render(ctx, '#/folders/F3')
  setReachable(false)
  await render(ctx, '#/folders/F2')
  const second = await render(ctx, '#/folders/F3')
  expect(ctx.root.querySelectorAll('[data-prks-role="offline-provenance-banner"]')).toHaveLength(1)
  ctx.root.insertAdjacentHTML('afterbegin', '<div class="api-warning-banner">Old</div>')
  setReachable(true)
  expect(second).toMatchObject({ host, preserveWorkspace: true })
  await render(ctx, '#/folders/F2')
  expect(ctx.root.querySelector('.api-warning-banner, [data-prks-role="offline-provenance-banner"]')).toBeNull()
  expect(host.querySelector('[data-prks-role="folder-detail"]')).not.toBeNull()
  expect(enter).toHaveBeenCalledOnce()
})
