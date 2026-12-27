import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerWorkPanelReadBridge, resetWorkPanelReadForTests } from './features/work/panel-session'
import {
  answers, type ClassicContext, closeClassicPage, loadClassicPage, openClassicPage, page, queueChanged,
} from './test-support/classic-page'

type Fields = Record<string, unknown>

let ctx: ClassicContext
let id = ''
let count = 0
const present = vi.fn()
const refresh = vi.fn()
const panel = () => document.getElementById('panel-content')!
const work = (more: Fields = {}) => ({ id, title: 'Old', status: 'Planned', doc_type: 'book', file_path: 'a.pdf', roles: [], tags: [], ...more })
const store = () => page.prksSync.store as Record<string, (...args: unknown[]) => Promise<unknown>>
const edit = (fields: Fields) => store().saveWorkMetadataFields!(
  id, fields, Object.fromEntries(Object.keys(fields).map((name) => [name, { value: String(work()[name as 'title'] ?? ''), revision: 1 }])))
const open = async (more: Fields = {}, mode = 'view') => {
  answers.set(`/api/works/${id}`, work(more))
  await page.prksRenderTabRoute(ctx, `#/works/${id}`, { leaveApproved: true })
  ctx.ui.workDetailsMode = mode
  ;(page.updatePanelContent as (tab: string) => void)('details')
}

beforeAll(async () => {
  await loadClassicPage()
  page.prksMountWorkDetail = vi.fn(async (owner: unknown, _root: unknown, mounted: unknown) => {
    ;(owner as ClassicContext).setEntity('work', mounted)
    return true
  })
  page.prksVuePresentWorkPanelRead = present
  page.prksVueRefreshWorkPanelRead = refresh
  page.prksWorkPanelReadOwns = () => true
  page.prksWorkspaceSnapshot = () => ({ focusedTabId: 'main', mainTabId: 'main', tabs: [] })
})
beforeEach(() => {
  ctx = openClassicPage()
  document.body.insertAdjacentHTML('beforeend', '<div id="right-panel"><div id="panel-content"></div></div>')
  id = `N${(count += 1)}`
  present.mockReset()
  refresh.mockReset().mockReturnValue(true)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await closeClassicPage()
})

const credit = () => store().saveWorkPersonRole!(
  id, { person_id: 'P1', role_type: 'Author', state: '' }, { state: null, revision: 0 }, { person: { id: 'P1', first_name: 'Ana', last_name: 'Lee' } },
)
const show = () => (page.updatePanelContent as (tab: string) => void)('details')
const click = (selector: string) => panel().querySelector<HTMLElement>(selector)!.click()
const links = () => [...panel().querySelectorAll('a')].map((link) => link.getAttribute('href'))

describe('the panel of a file', () => {
  it('shows the changes that wait on this device and keeps the values of the server for the forms', async () => {
    await edit({ title: 'New', status: 'In Progress' })
    await credit()
    await open()
    const shown = {
      ownerTabId: 'main', ownerGeneration: ctx.generation, workId: id, sourceKind: 'pdf', statusIcon: 'play',
      docType: { value: 'book', label: 'Book' },
      work: { title: 'Old', status: 'Planned', roles: [] },
      effectiveWork: { title: 'New', status: 'In Progress', roles: [{ id: 'P1' }] },
    }
    expect(present.mock.lastCall![0]).toMatchObject(shown)
    ctx.setEntity('work', work({ publisher: 'Fen Press' }))
    show()
    expect(present.mock.lastCall![0]).toMatchObject({ ...shown, work: { ...shown.work, publisher: 'Fen Press' } })
  })

  it('takes a changed field without the people, and nothing when the changes cannot be read', async () => {
    await open()
    await edit({ title: 'New', doc_type: 'article', status: 'Completed' })
    const fields = () => refresh.mock.calls.map(([request]) => request as Fields).filter((request) => request.effectiveWork)
    refresh.mockClear()
    queueChanged()
    await vi.waitFor(() => expect(fields()).not.toHaveLength(0))
    expect(fields().at(-1)).toMatchObject({
      workId: id, effectiveWork: { title: 'New' }, docType: { value: 'article' }, statusIcon: 'check',
    })
    expect(fields().at(-1)!.effectiveWork).not.toHaveProperty('roles')
    await store().coalesceWorkTag!(id, 'T1', true, false, 0, { id: 'T1', name: 'Marsh', color: '#abc' })
    queueChanged()
    await vi.waitFor(() => expect(refresh.mock.calls.flatMap(([request]) => (request as Fields).tags ?? [])).toContainEqual({ id: 'T1', name: 'Marsh', color: '#abc' }))
    refresh.mockClear()
    vi.spyOn(store() as { listOperations: () => Promise<unknown> }, 'listOperations').mockRejectedValue(new Error('No storage'))
    queueChanged()
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(fields()).toEqual([])
  })

  it('saves the reminders when the user leaves the field', async () => {
    await open({ private_notes: '', private_note_revision: 1, research_note_revision: 1 })
    const notes = panel().querySelector<HTMLTextAreaElement>('.prks-private-notes-input')!
    notes.value = 'Read the last chapter'
    notes.dispatchEvent(new Event('input', { bubbles: true }))
    notes.dispatchEvent(new Event('blur'))
    await vi.waitFor(async () => expect(JSON.stringify(await store().listOperations!())).toContain('Read the last chapter'))
  })

  it('opens each form from its own card', async () => {
    await open()
    for (const mode of ['metadata', 'people', 'tags']) {
      click(`[data-prks-action="work-details-mode"][data-prks-action-arg="${mode}"]`)
      expect(ctx.ui.workDetailsMode).toBe(mode)
      ctx.ui.workDetailsMode = 'view'
      show()
    }
  })

  it('moves a video to another folder or playlist from its own cards', async () => {
    await open({ file_path: null, source_url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa' })
    for (const kind of ['folder', 'playlist']) {
      expect(panel().querySelector(`#prks-work-${kind}-search`)).toBeNull()
      await vi.waitFor(() => {
        click(`#prks-work-${kind}-edit-btn`)
        expect(panel().querySelector(`#prks-work-${kind}-search`)).not.toBeNull()
      })
    }
  })

  it('runs its actions before a listener around them can stop the event', async () => {
    await open()
    const stop = (event: Event) => event.stopPropagation()
    for (const type of ['click', 'keydown']) panel().addEventListener(type, stop)
    click('[data-prks-action="work-details-mode"][data-prks-action-arg="people"]')
    expect(ctx.ui.workDetailsMode).toBe('people')
    panel().insertAdjacentHTML('beforeend', '<span role="button" data-prks-key-activate></span>')
    const chip = panel().querySelector<HTMLElement>('[data-prks-key-activate]')!
    const run = vi.fn()
    chip.addEventListener('click', run)
    chip.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(run).toHaveBeenCalledOnce()
    for (const type of ['click', 'keydown']) panel().removeEventListener(type, stop)
  })

  it.each(['view', 'tags'])('links a web address only (%s)', async (mode) => {
    await open({ source_url: 'https://example.test/a?b=1&c=2' }, mode)
    expect(links()).toContain('https://example.test/a?b=1&c=2')
    for (const address of ['javascript:alert(1)', 'data:text/html,<b>x</b>', 'file:///a.pdf', 'a.pdf']) {
      ctx.setEntity('work', work({ source_url: address }))
      show()
      expect(links()).toEqual([])
      expect(panel().textContent).toContain(address)
      expect(panel().querySelector('b')).toBeNull()
    }
  })
})

it('the panel of a file has a place for each part that Vue writes, and its own buttons', async () => {
  registerWorkPanelReadBridge(window)
  const copy = vi.spyOn(page as unknown as { copyBibTeX: () => void }, 'copyBibTeX').mockReturnValue()
  const remove = vi.spyOn(page as unknown as { deleteWork: () => void }, 'deleteWork').mockReturnValue()
  try {
    await credit()
    await open({
      file_path: null, source_url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', publisher: 'Fen Press',
      folder_id: 'F1', folder_title: 'Surveys', playlist_id: 'L1', playlist_title: 'Course',
      tags: [{ id: 'T1', name: 'Marsh', color: '#abc', aliases: [] }],
    })
    const text = (role: string) => panel().querySelector(`[data-prks-role="${role}"]`)!.textContent
    await vi.waitFor(() => expect(text('work-people-read')).toContain('Ana Lee'))
    expect(text('work-bib-rows')).toContain('Fen Press')
    expect(text('work-tags-read')).toContain('Marsh')
    expect(text('work-folder-read')).toContain('Surveys')
    expect(text('work-playlist-read')).toContain('Course')
    expect(panel().querySelector('[data-prks-role="work-panel-citation"]')!.childElementCount).toBeGreaterThan(0)
    click('.copy-bibtex-btn')
    expect(copy).toHaveBeenCalledWith(id, panel().querySelector('.copy-bibtex-btn'))
    click('.delete-work-btn')
    expect(remove).toHaveBeenCalledWith(id, ctx)
  } finally {
    resetWorkPanelReadForTests()
    page.prksVuePresentWorkPanelRead = present
    page.prksVueRefreshWorkPanelRead = refresh
    page.prksWorkPanelReadOwns = () => true
  }
})

describe.each([
  ['file', 'work', 'renderWorkTagsChips'],
  ['folder', 'folder', 'renderFolderTagsChipsHtml'],
])('the tags of a %s', (_name, kind, chips) => {
  it('take their color from a CSS hex color only', () => {
    const cssClass = vi.spyOn(page as unknown as { prksCssVarClass: (name: string, value: string) => string }, 'prksCssVarClass')
    const applied = (color: string) => {
      ;(page[chips] as (record: unknown) => string)({ id, tags: [{ id: 'T1', name: 'Marsh', color, aliases: [] }] })
      return cssClass.mock.lastCall
    }
    for (const good of ['#abc', '#abcd', '#0a1b2c', '#0A1B2C3D']) expect(applied(good)).toEqual(['--tag-accent', good])
    for (const bad of ['', 'red', '#12345', '#abcdefg', 'x;background:url(https://example.test)']) {
      expect(applied(bad)).toEqual(['--tag-accent', '#6d6cf7'])
    }
  })

  it('are made with Enter in the search field, which waits for the tags of the library', async () => {
    answers.set('/api/tags', [{ id: 'T1', name: 'Marsh', color: '#abc', aliases: [] }])
    const options = `/api/${kind}s/${id}/tag-options`
    if (kind === 'work') {
      answers.set(options, { work_id: id, assigned: [], known_absent: {} })
      await open({}, 'tags')
    } else {
      answers.set(options, { folder_id: id, assigned: [], known_absent: {} })
      ctx.beginRoute({ name: 'folder-detail', hash: `#/folders/${id}`, canonicalHash: `#/folders/${id}`, params: { folderId: id } })
      ctx.setEntity('folder', { id, title: 'Surveys', works: [], children: [], tags: [], parent: null, parent_id: null })
      show()
    }
    const input = panel().querySelector<HTMLInputElement>(`#${kind}-tag-search`)!
    expect(input.disabled).toBe(true)
    await vi.waitFor(() => expect(input.disabled).toBe(false))
    input.focus()
    input.value = 'Reeds'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await vi.waitFor(() => expect(panel().querySelector('.result-item--create')).not.toBeNull())
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await vi.waitFor(async () => {
      const queued = await store().listOperations!() as { operation: string; entity_id: string }[]
      expect(queued.map(({ operation }) => operation)).toEqual(expect.arrayContaining(['CREATE_TAG', `ADD_${kind.toUpperCase()}_TAG`]))
    })
  })
})

it('the panel of a playlist links a web address only', () => {
  ctx.beginRoute({ name: 'playlist-detail', hash: '#/playlists/L1', canonicalHash: '#/playlists/L1', params: { playlistId: 'L1' } })
  const playlist = (address: string) => {
    ctx.setEntity('playlist', { id: 'L1', title: 'Course', original_url: address, items: [] })
    show()
  }
  playlist('https://example.test/list')
  expect(links()).toContain('https://example.test/list')
  playlist('javascript:alert(1)')
  expect(links()).toEqual([])
  expect(panel().textContent).toContain('javascript:alert(1)')
})
