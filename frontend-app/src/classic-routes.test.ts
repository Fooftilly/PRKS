import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ARGUMENTS_RETAIN_SURFACE_KEY } from './features/arguments/session'
import { PLAYLISTS_RETAIN_SURFACE_KEY } from './features/playlists/session'
import { POSITIONS_RETAIN_SURFACE_KEY } from './features/positions/session'
import {
  answers, type ClassicContext, closeClassicPage, dismissRoute, loadClassicPage, openClassicPage, page, presented, render, requests, setReachable,
} from './test-support/classic-page'

type Row = Record<string, unknown> & { id: string }

const argument = (id: string, name: string, more: object = {}): Row => ({ id, name, kind: 'argument', targets: [], sources: [], ...more })
const argumentPage = (id: string, name: string, more: object = {}) => argument(id, name, { responses: [], mentions: [], verdicts: [], ...more })
const position = (id: string, name: string, more: object = {}): Row => ({ id, name, arguments: [], ...more })
const playlist = (id: string, title: string): Row => ({ id, title, item_count: 0 })
const playlistPage = (id: string, title: string, items: Row[] = []) => ({ id, title, items })
const work = (id: string, title: string, more: object = {}): Row => ({ id, title, doc_type: 'book', abstract_excerpt: '', ...more })

let ctx: ClassicContext
const queue = () => page.prksSync.store as Record<string, (...args: unknown[]) => Promise<{ entity_id: string; op_id: string }>>
const was = (value: string) => ({ value, revision: 1 })
const banner = () => ctx.root.querySelector('[data-prks-role="offline-provenance-banner"]')
const rename = {
  argument: (id: string, from: string, to: string) => queue().saveArgumentFields!(id, { name: to }, { name: was(from) }),
  position: (id: string, from: string, to: string) => queue().savePositionFields!(id, { name: to }, { name: was(from) }),
  playlist: (id: string, from: string, to: string) => queue().savePlaylistFields!(id, { title: to }, { title: was(from) }),
  work: (id: string, from: string, to: string) => queue().saveWorkMetadataFields!(id, { title: to }, { title: was(from) }),
}

beforeAll(loadClassicPage)
beforeEach(() => { ctx = openClassicPage() })
afterEach(async () => {
  vi.restoreAllMocks()
  await closeClassicPage()
})

const RECORDS = [
  {
    record: 'argument' as const, index: 'arguments', retain: ARGUMENTS_RETAIN_SURFACE_KEY, label: 'name', row: argument, detail: argumentPage,
    create: () => queue().createArgument!({ name: 'New', kind: 'stance' }), remove: (id: string) => queue().deleteArgument!(id, 'Old'),
    page: 'Arguments & Stances', noRecord: 'Argument or Stance not available offline', missing: 'Argument not found',
  },
  {
    record: 'position' as const, index: 'positions', retain: POSITIONS_RETAIN_SURFACE_KEY, label: 'name', row: position, detail: position,
    create: () => queue().createPosition!({ name: 'New' }), remove: (id: string) => queue().deletePosition!(id, 'Old'),
    page: 'Positions', noRecord: 'Position not available offline', missing: 'Position not found',
  },
  {
    record: 'playlist' as const, index: 'playlists', retain: PLAYLISTS_RETAIN_SURFACE_KEY, label: 'title', row: playlist, detail: playlistPage,
    create: () => queue().createPlaylist!({ title: 'New' }), remove: (id: string) => queue().deletePlaylist!(id, 'Old'),
    page: 'Playlists', noRecord: 'Playlist not available offline', missing: 'Playlist not found',
  },
]

describe('the Recent page', () => {
  it('shows an open that reaches the server after its list was read there', async () => {
    const { prksSync } = page
    await queue().recordWorkOpened!('W1', '2026-12-27T10:00:00.000Z', { recent_item: work('W1', 'Opened', { last_opened_at: '2026-12-27 10:00:00.000' }) })
    const waiting = await queue().listOperations!()
    let sent = false
    answers.set('/api/recent', () => {
      sent = true
      return []
    })
    page.prksSync = { ...prksSync, store: { ...queue(), listOperations: async () => (sent ? [] : waiting) as never } }
    try {
      expect((await render(ctx, '#/recent')).rows).toMatchObject([{ id: 'W1', title: 'Opened' }])
    } finally {
      page.prksSync = prksSync
    }
  })
})

describe('the page of a person', () => {
  const made = { file_size_bytes: 7, duration_ms: 90000, picture_count: 4, copy_kind: 'paper' }
  const REVISIONS = Object.fromEntries(['first_name', 'last_name', 'aliases', 'about', 'image_url', 'link_wikipedia', 'link_stanford_encyclopedia', 'link_iep', 'links_other', 'birth_date', 'death_date']
    .map((field) => [field, 1]))
  const person = (works: Row[] = []) => ({ id: 'P1', first_name: 'Ada', last_name: 'Byron', works, groups: [], field_revisions: REVISIONS })
  const cards = async () => ((await render(ctx, '#/people/P1')).person as { works: Row[] }).works

  it('keeps on its cards what a file is made of', async () => {
    answers.set('/api/persons/P1', person([work('W1', 'Notes', { ...made, role_type: 'Author' })]))
    expect(await cards()).toMatchObject([{ id: 'W1', ...made }])
  })

  it('keeps it also for a file that was linked on this device', async () => {
    page.prksMountWorkDetail = async (owner: unknown, _root: unknown, mounted: unknown) => {
      ;(owner as ClassicContext).setEntity('work', mounted)
      return true
    }
    answers.set('/api/works/W1', work('W1', 'Notes', { ...made, roles: [], tags: [] }))
    answers.set('/api/works/W1/people-state', { work_id: 'W1', scopes: [] })
    answers.set('/api/persons/P1', person())
    await render(ctx, '#/works/W1')
    const link = page.prksLinkPersonToOpenFile as (input: object) => Promise<{ code: string }>
    expect((await link({ work_id: 'W1', person: person(), role_type: 'Author', stillOwns: () => true })).code).toBe('saved')
    expect(await cards()).toMatchObject([{ id: 'W1', ...made }])
  })
})

describe.each(RECORDS)('the $index pages', ({ record, index, retain, label, row, detail, create, remove, page: title, noRecord, missing }) => {
  const names = (request: Record<string, unknown>) => (request.items as Row[]).map((item) => item[label])
  const open = (id: string, options?: object) => render(ctx, `#/${index}/${id}`, options)

  it('list the records with the changes that wait on this device', async () => {
    answers.set(`/api/${index}`, [row('R1', 'Old'), row('R2', 'Gone')])
    await rename[record]('R1', 'Old', 'Renamed')
    await remove('R2')
    await create()
    const request = await render(ctx, `#/${index}`)
    expect(request).toMatchObject({ feature: index, availability: 'ready', generation: ctx.generation, shell: true })
    expect(names(request).sort()).toEqual(['New', 'Renamed'])
    expect(banner()).toBeNull()
  })

  it('show the last list that was read when PRKS cannot be reached', async () => {
    answers.set(`/api/${index}`, [row('R1', 'Old')])
    await render(ctx, `#/${index}`)
    setReachable(false)
    expect(names(await render(ctx, `#/${index}`))).toEqual(['Old'])
    expect(banner()).not.toBeNull()
  })

  it('show a record that was made offline before any list was read', async () => {
    setReachable(false)
    expect(await render(ctx, `#/${index}`)).toMatchObject({ feature: index, availability: 'unavailable', items: [] })
    // The tab keeps the name of the page, which can fill as soon as PRKS is reached.
    expect(document.title).toBe(`${title} — PRKS`)
    const { entity_id: id } = await create()
    expect(names(await render(ctx, `#/${index}`))).toEqual(['New'])
    expect(await open(id)).toMatchObject({ availability: 'ready', [record]: { id, [label]: 'New' } })
    expect(document.title).toContain('New')
  })

  it('open a record with the changes that wait on this device', async () => {
    answers.set(`/api/${index}/R1`, detail('R1', 'Old'))
    await rename[record]('R1', 'Old', 'Renamed')
    const request = await open('R1')
    expect(request).toMatchObject({ feature: `${record}-detail`, availability: 'ready', [`${record}Id`]: 'R1', [record]: { id: 'R1', [label]: 'Renamed' } })
    expect(ctx.getEntity(record)).toMatchObject({ id: 'R1', [label]: 'Renamed' })
    expect(document.title).toContain('Renamed')
    expect(banner()).toBeNull()

    setReachable(false)
    expect(await open('R1')).toMatchObject({ availability: 'ready', [record]: { [label]: 'Renamed' } })
    expect(banner()).not.toBeNull()
  })

  it('tell a record that does not exist from one that cannot be read', async () => {
    expect(await open('R1')).toMatchObject({ availability: 'not-found', [`${record}Id`]: 'R1' })
    expect(document.title).toContain(missing)
    setReachable(false)
    expect(await open('R2')).toMatchObject({ availability: 'unavailable', [`${record}Id`]: 'R2' })
    expect(document.title).toContain(noRecord)
  })

  it('do not open a record that was deleted on this device', async () => {
    answers.set(`/api/${index}/R1`, detail('R1', 'Old'))
    await remove('R1')
    expect(await open('R1')).toMatchObject({ availability: 'unavailable' })
    expect(ctx.getEntity(record)).toBeNull()
  })

  it('keep the mounted view for another page of the same records only', async () => {
    answers.set(`/api/${index}`, [row('R1', 'Old')])
    const { host } = await render(ctx, `#/${index}`)
    host.innerHTML = `<div data-prks-${index}-index-view></div>`
    dismissRoute.mockClear()
    const busy: (string | null)[] = []
    answers.set(`/api/${index}/R1`, () => {
      busy.push(ctx.root.getAttribute('aria-busy'))
      return detail('R1', 'Old')
    })
    const kept: unknown[] = []
    const watchCleanup = () => ctx.registerCleanup(() => kept.push(ctx[retain]))
    watchCleanup()
    expect((await open('R1')).host).toBe(host)
    expect((await render(ctx, `#/${index}`)).host).toBe(host)
    expect(dismissRoute).not.toHaveBeenCalled()
    expect(busy[0]).toBe('true')
    watchCleanup()
    await render(ctx, '#/types')
    expect(kept).toEqual([true, false])
    expect(dismissRoute).toHaveBeenCalledWith(ctx)
  })

  it('remove the mounted view when a new read fails', async () => {
    answers.set(`/api/${index}`, [row('R1', 'Old')])
    const { host } = await render(ctx, `#/${index}`)
    host.innerHTML = `<div data-prks-${index}-index-view></div>`
    answers.set(`/api/${index}`, 500)
    await render(ctx, `#/${index}`)
    expect(presented.at(-1)).toMatchObject({ feature: 'page-state', state: { kind: 'failed', reason: expect.stringContaining('500') } })
    expect(ctx.root.querySelector(`[data-prks-${index}-index-view]`)).toBeNull()
  })
})

describe('the Arguments page', () => {
  it('reads all records once and filters each kind on this device', async () => {
    answers.set('/api/arguments', [argument('A1', 'One'), argument('A2', 'Two', { kind: 'stance' })])
    expect(await render(ctx, '#/arguments?kind=stance')).toMatchObject({ kind: 'stance', items: [{ id: 'A2' }] })
    setReachable(false)
    expect(await render(ctx, '#/arguments?kind=argument')).toMatchObject({ kind: 'argument', items: [{ id: 'A1' }] })
    expect((await render(ctx, '#/arguments')).kind).toBe('all')
  })

  it('names what an argument points at by its new name', async () => {
    answers.set('/api/arguments/A1', argumentPage('A1', 'One', {
      targets: [{ id: 'P1', type: 'position', name: 'Old position' }, { id: 'A2', type: 'argument', name: 'Old target' }],
      responses: [{ id: 'A3', name: 'Old response' }],
      sources: [{ work_id: 'W1', work_title: 'Old file', authors: [] }],
    }))
    await rename.position('P1', 'Old position', 'New position')
    await rename.argument('A2', 'Old target', 'New target')
    await rename.argument('A3', 'Old response', 'New response')
    await rename.work('W1', 'Old file', 'New file')
    expect((await render(ctx, '#/arguments/A1')).argument).toMatchObject({
      targets: [{ name: 'New position' }, { name: 'New target' }], responses: [{ name: 'New response' }], sources: [{ work_title: 'New file' }],
    })
  })

  it('tells the view when PRKS refreshes the page by itself', async () => {
    answers.set('/api/arguments/A1', argumentPage('A1', 'One'))
    expect((await render(ctx, '#/arguments/A1')).internalRefresh).toBe(false)
    expect((await render(ctx, '#/arguments/A1', { internalRefresh: true })).internalRefresh).toBe(true)
  })
})

it('a Position names its arguments by their new name', async () => {
  answers.set('/api/positions/P1', position('P1', 'One', { arguments: [{ id: 'A1', name: 'Old' }] }))
  await rename.argument('A1', 'Old', 'New')
  expect((await render(ctx, '#/positions/P1')).position).toMatchObject({ arguments: [{ id: 'A1', name: 'New' }] })
})

describe.each([
  ['argument', '/api/arguments/R1', argumentPage('R1', 'One')],
  ['playlist', '/api/playlists/R1', playlistPage('R1', 'One')],
])('a cached page of a record: %s', (record, path, body) => {
  it('is read again after a reconnect, but not under an open editor', async () => {
    const hash = path.replace('/api', '#')
    answers.set(path, body)
    await render(ctx, hash)
    setReachable(false)
    await render(ctx, hash)
    setReachable(true)
    await page.prksRequest('/api/tags')
    presented.length = 0
    ctx.ui[`${record}Editing`] = true
    await page.prksOfflineMaybeRefreshRoute(ctx)
    expect(ctx.ui[`${record}Editing`]).toBe(true)
    ctx.ui[`${record}Editing`] = false
    await page.prksOfflineMaybeRefreshRoute(ctx)
    await vi.waitFor(() => expect(presented).toHaveLength(1))
    expect(banner()).toBeNull()
  })
})

describe('a playlist', () => {
  it('shows a file that was added on this device, by its new title', async () => {
    answers.set('/api/playlists/L1', playlistPage('L1', 'One', [{ id: 'W1', title: 'Old', position: 0 }]))
    answers.set('/api/works?projection=browse', [work('W2', 'Second')])
    await rename.work('W1', 'Old', 'New')
    await queue().setWorkPlaylist!('W2', 'L1', { playlist_id: '', revision: 0 })
    const { items } = (await render(ctx, '#/playlists/L1')).playlist as { items: Row[] }
    expect(items.map((item) => item.title)).toEqual(['New', 'Second'])
    expect(ctx.routeSidebar).toEqual({ playlistTitle: 'One', itemCount: 2 })
  })

  it.each(['#/playlists', '#/playlists/L1'])('cannot be changed from %s while PRKS cannot be reached', async (hash) => {
    answers.set('/api/playlists', [playlist('L1', 'One')])
    answers.set('/api/playlists/L1', playlistPage('L1', 'One'))
    vi.spyOn(page, 'prksVuePresentRoute').mockImplementation((request) => {
      request.host.innerHTML = '<button id="prks-playlist-add-clear"></button>'
      return true
    })
    const button = () => ctx.root.querySelector<HTMLButtonElement>('button')!
    await render(ctx, hash)
    expect(button().disabled).toBe(false)
    setReachable(false)
    await render(ctx, hash)
    expect(button().disabled).toBe(true)
  })
})

describe('the Types pages', () => {
  const read = () => answers.set('/api/works?projection=browse', [work('W1', 'One'), work('W2', 'Two', { doc_type: 'article' })])

  it('count the files with the changes that wait on this device', async () => {
    read()
    await queue().saveWorkMetadataFields!('W2', { doc_type: 'book' }, { doc_type: was('article') })
    expect(await render(ctx, '#/types')).toMatchObject({ feature: 'types', rows: [{ value: 'book', count: 2 }] })
    expect(ctx.routeSidebar).toEqual({ typeCount: 1, totalFiles: 2 })
  })

  it('list the files of one type with the changes that wait on this device', async () => {
    read()
    await queue().saveWorkMetadataFields!('W1', { doc_type: 'article' }, { doc_type: was('book') })
    expect(await render(ctx, '#/types/article')).toMatchObject({
      feature: 'type-detail', docType: 'article', label: 'Article', canonicalHash: '#/types/article', offlineCached: false, rows: [{ id: 'W1' }, { id: 'W2' }],
    })
    expect(ctx.routeSidebar).toMatchObject({ workCount: 2 })
  })

  it('show the last list that was read when PRKS cannot be reached', async () => {
    setReachable(false)
    for (const hash of ['#/types', '#/types/book']) {
      await page.prksRenderTabRoute(ctx, hash, { leaveApproved: true })
      expect(presented.splice(0)).toMatchObject([{ feature: 'page-state', state: { kind: 'offline', reason: 'Types not available offline' } }])
      expect(document.title).toBe(hash === '#/types' ? 'File Types — PRKS' : 'File Type — PRKS')
    }
    setReachable(true)
    read()
    await render(ctx, '#/types')
    setReachable(false)
    await render(ctx, '#/types')
    expect(banner()).not.toBeNull()
    expect((await render(ctx, '#/types/book')).offlineCached).toBe(true)
    expect(banner()).not.toBeNull()
  })
})

describe('the Tags page', () => {
  it('shows the tags as this device left them, before the server has the changes', async () => {
    answers.set('/api/tags?usage=1', [{ id: 'T1', name: 'one' }, { id: 'T2', name: 'two' }, { id: 'T3', name: 'three' }])
    await queue().deleteTag!('T1', 'one')
    await queue().mergeTag!('T2', 'T3')
    await queue().setTagField!('T3', 'name', 'drei', { value: 'three', revision: 0 })
    await queue().createTag!({ name: 'four' })
    expect(await render(ctx, '#/tags')).toMatchObject({
      feature: 'tags', tags: [{ id: 'T3', name: 'drei' }, { name: 'four', work_count: 0, folder_count: 0 }],
    })
  })

  describe('after a change of an alias', () => {
    const report = vi.fn()
    beforeEach(async () => {
      page.prksVueReportTagsRefreshFailure = report.mockClear()
      answers.set('/api/tags?usage=1', [{ id: 'T1', name: 'one' }])
      await render(ctx, '#/tags')
      presented.length = 0
      requests.length = 0
    })

    it('reads the tags again', async () => {
      answers.set('/api/tags?usage=1', [{ id: 'T1', name: 'one', aliases: ['uno'] }])
      expect(await page.prksReloadTagsVocabulary(ctx, ctx.generation)).toBe(true)
      expect(presented).toMatchObject([{ feature: 'tags', generation: ctx.generation, tags: [{ aliases: ['uno'] }] }])
    })

    it('paints a change over the last read when it is queued, and reads again when it is gone', async () => {
      const edit = await queue().setTagField!('T1', 'name', 'uno', { value: 'one', revision: 0 })
      await page.prksTagsQueueChanged(ctx, ctx.generation)
      expect(requests).toEqual([])
      expect(presented.splice(0)).toMatchObject([{ tags: [{ id: 'T1', name: 'uno', base: { name: { value: 'one', revision: 0 } } }] }])
      await page.prksTagsQueueChanged(ctx, ctx.generation)
      expect(presented).toEqual([])
      await queue().setTagField!('T1', 'name', 'one', { value: 'one', revision: 0, pendingOp: edit.op_id })
      await page.prksTagsQueueChanged(ctx, ctx.generation)
      expect(requests).toHaveLength(1)
      expect(presented).toMatchObject([{ tags: [{ id: 'T1', name: 'one' }] }])
    })

    it('keeps the list and tells the user when the read fails', async () => {
      answers.set('/api/tags?usage=1', 500)
      expect(await page.prksReloadTagsVocabulary(ctx, ctx.generation)).toBe(false)
      expect(presented).toEqual([])
      expect(report).toHaveBeenCalledExactlyOnceWith(ctx, 'Request failed (500)')
    })

    it.each([200, 500])('leaves the page alone when it opened again during the read (%i)', async (status) => {
      const generation = ctx.generation
      let opened: Promise<unknown> | undefined
      answers.set('/api/tags?usage=1', () => {
        opened = render(ctx, '#/tags')
        return status === 200 ? [] : status
      })
      expect(await page.prksReloadTagsVocabulary(ctx, generation)).toBe(false)
      await opened
      expect(presented.filter((request) => request.generation === generation)).toEqual([])
      expect(report).not.toHaveBeenCalled()
    })

    it('reads nothing for a page that the user left before', async () => {
      const left = ctx.generation
      await render(ctx, '#/types')
      requests.length = 0
      expect(await page.prksReloadTagsVocabulary(ctx, left)).toBe(false)
      expect(await page.prksReloadTagsVocabulary(ctx, ctx.generation)).toBe(false)
      expect(requests).toEqual([])
    })
  })
})

it('the Publishers page needs a connection', async () => {
  expect((await render(ctx, '#/publishers')).feature).toBe('publishers')
  setReachable(false)
  await render(ctx, '#/types')
  presented.length = 0
  await render(ctx, '#/publishers')
  expect(presented).toMatchObject([{ feature: 'page-state', state: { kind: 'offline', page: 'Publishers' } }])
  expect(document.title).toBe('Publishers — PRKS')
})
