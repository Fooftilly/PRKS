import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { finishFolderCreate } from './features/create-forms/folder-effects'
import {
  answers, presented, type ClassicContext, closeClassicPage, loadClassicPage, openClassicPage, page, requests, setReachable,
} from './test-support/classic-page'

interface Shown {
  availability: string
  lifecycle: string
  provenance: string
  work: Record<string, unknown> | null
  effectiveWork: Record<string, unknown> | null
}

let ctx: ClassicContext
let id = ''
let count = 0
const mount = vi.fn()
const updatePanel = vi.fn()
const recordOpened = vi.fn()
const navigate = vi.fn()

const work = (title: string, more: object = {}) => ({ id, title, doc_type: 'book', roles: [], tags: [], ...more })
const store = () => page.prksSync.store as Record<string, (...args: unknown[]) => Promise<{ entity_id: string }>>
const rename = (from: string, to: string) => store().saveWorkMetadataFields!(id, { title: to }, { title: { value: from, revision: 1 } })
const file = (folder: string) => store().setWorkFolder!(id, folder, { folder_id: '', revision: 1 })
const list = (playlist: string) => store().setWorkPlaylist!(id, playlist, { playlist_id: '', revision: 1 })
const credit = () => store().saveWorkPersonRole!(
  id, { person_id: 'P1', role_type: 'Author', state: '' }, { state: null, revision: 0 }, { person: { id: 'P1', first_name: 'Ana', last_name: 'Lee' } },
)
const serve = (title: string, more: object = {}) => answers.set(`/api/works/${id}`, work(title, more))
const open = (options: object = {}) => page.prksRenderTabRoute(ctx, `#/works/${id}`, { leaveApproved: true, ...options })
const shown = () => (ctx.getResource as (kind: string) => Shown)('workRouteProjection')
const banner = () => ctx.root.querySelector('[data-prks-role="offline-provenance-banner"]')
const unavailable = () => presented.find(({ feature, state }) => feature === 'page-state' && (state as { kind: string }).kind === 'unsaved')

beforeAll(async () => {
  await loadClassicPage()
  page.prksMountWorkDetail = mount
  page.updatePanelContent = updatePanel
  page.prksRecordWorkOpened = recordOpened
  page.prksNavigate = navigate
})
beforeEach(() => {
  ctx = openClassicPage()
  // The page keeps the pending changes that it read last, so each test has its own file.
  id = `W${(count += 1)}`
  for (const mock of [mount, updatePanel, recordOpened, navigate]) mock.mockReset()
})
afterEach(async () => {
  vi.restoreAllMocks()
  await closeClassicPage()
})

describe('the page of a file', () => {
  it('shows the changes that wait on this device and edits from the values of the server', async () => {
    serve('Old')
    await rename('Old', 'New')
    await credit()
    await file('F1')
    await list('L1')
    const placed = { folder_id: 'F1', playlist_id: 'L1' }
    const atMount: unknown[] = []
    mount.mockImplementation(async (owner: ClassicContext, _root, mounted) => {
      atMount.push(shown())
      await vi.waitFor(() => expect(shown().work).toMatchObject(placed))
      owner.setEntity('work', mounted)
    })
    await open()
    expect(atMount).toMatchObject([{
      availability: 'ready', lifecycle: 'ordinary', provenance: 'server',
      work: { title: 'Old', roles: [] }, effectiveWork: { title: 'New', roles: [{ id: 'P1' }] },
    }])
    expect(mount).toHaveBeenCalledExactlyOnceWith(
      ctx, ctx.root, expect.objectContaining({ id, title: 'Old' }), expect.objectContaining({ workId: id, generation: ctx.generation, sourcePrepared: true }),
    )
    expect(shown()).toMatchObject({ work: { title: 'Old', ...placed }, effectiveWork: { title: 'New', ...placed } })
    expect(ctx.getEntity('work')).toMatchObject({ title: 'Old', ...placed })
    expect(document.title).toContain('Old')
    expect(banner()).toBeNull()
  })

  it('shows the copy on this device when PRKS cannot be reached', async () => {
    serve('Old')
    await open()
    setReachable(false)
    await open()
    expect(shown()).toMatchObject({ availability: 'ready', provenance: 'cache', work: { title: 'Old' } })
    expect(banner()).not.toBeNull()
  })

  it('tells a file that does not exist from one that cannot be read', async () => {
    await open()
    expect(shown()).toMatchObject({ availability: 'not-found', work: null })
    expect(document.title).toContain('File not found')
    setReachable(false)
    mount.mockClear()
    await open()
    expect(shown()).toMatchObject({ availability: 'unavailable', work: null })
    expect(document.title).toContain('File not available offline')
    expect(unavailable()).toBeDefined()
    expect(mount).not.toHaveBeenCalled()
  })

  it('shows a file that was made on this device without asking PRKS for it', async () => {
    setReachable(false)
    const made = await store().createWork!({
      title: 'New', doc_type: 'book', status: 'Planned', source: { kind: 'video', url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa' },
    }) as unknown as { create: { entity_id: string } }
    id = made.create.entity_id
    await open()
    expect(shown()).toMatchObject({ availability: 'ready', lifecycle: 'unsent-create', provenance: 'local-unsent', work: { title: 'New' } })
    expect(requests).not.toContain(`/api/works/${id}`)
    expect(banner()).toBeNull()
  })

  it.each(['read before', 'never read'])('does not show a file that was deleted on this device (%s)', async (state) => {
    serve('Old')
    if (state === 'read before') await open()
    await store().deleteWork!(id)
    mount.mockClear()
    requests.length = 0
    await open()
    expect(shown()).toMatchObject({ availability: 'unavailable', lifecycle: 'pending-delete', work: null })
    expect(ctx.getEntity('work')).toBeNull()
    expect(unavailable()).toBeDefined()
    expect(mount).not.toHaveBeenCalled()
    expect(requests).not.toContain(`/api/works/${id}`)
  })

  it('shows the new video of a video file', async () => {
    serve('Old', { source_kind: 'video', source_url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa' })
    const url = 'https://www.youtube.com/watch?v=bbbbbbbbbbb'
    await store().saveWorkSource!(id, { kind: 'video', url, identity: 'youtube:bbbbbbbbbbb' }, { identity: 'youtube:aaaaaaaaaaa', revision: 1 })
    await open()
    expect(mount.mock.calls[0]![2]).toMatchObject({ source_url: url })
  })
})

describe('opening a file', () => {
  it('is recorded once, and not for a refresh by PRKS itself', async () => {
    serve('Old')
    recordOpened.mockReturnValue(new Promise(() => {}))
    await open()
    expect(recordOpened).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id }))
    await open({ internalRefresh: true })
    expect(recordOpened).toHaveBeenCalledOnce()
  })

  it.each([false, true])('goes to the file that it was merged into (refresh: %s)', async (internalRefresh) => {
    answers.set(`/api/works/${id}`, { ...work('Target'), id: 'W-target', merged_from: id })
    await open({ internalRefresh })
    expect(navigate).toHaveBeenCalledExactlyOnceWith('#/works/W-target', { replace: true, tabId: 'main', internalRefresh })
    expect(recordOpened).not.toHaveBeenCalled()
    expect(mount).not.toHaveBeenCalled()
  })
})

describe('a file with a copy on this device', () => {
  let finish: (operations: unknown) => void
  let operations: unknown[]

  /** Opens the file while the read of the queue hangs. */
  async function openBeforeTheQueue(change: () => Promise<unknown>): Promise<void> {
    serve('Old')
    await open()
    await change()
    operations = (await store().listOperations!()) as unknown as unknown[]
    vi.spyOn(store(), 'listOperations').mockReturnValue(new Promise((resolve) => { finish = resolve as typeof finish }))
    mount.mockClear()
    await open()
    expect(mount).toHaveBeenCalledOnce()
    updatePanel.mockClear()
  }

  it.each(['details', 'annotations'])('opens before the queue is read and then shows its changes in the panel %s', async (tab) => {
    await openBeforeTheQueue(async () => {
      await rename('Old', 'New')
      await credit()
    })
    ctx.ui.rightPanelTab = tab
    finish(operations)
    await vi.waitFor(() => expect(updatePanel).toHaveBeenCalledWith(tab))
    expect(shown()).toMatchObject({ work: { title: 'Old', roles: [] }, effectiveWork: { title: 'New', roles: [{ id: 'P1' }] } })
    expect(ctx.getEntity('work')).toMatchObject({ title: 'Old' })
  })

  it('leaves the panel of another tile alone', async () => {
    await openBeforeTheQueue(() => rename('Old', 'New'))
    vi.spyOn(page, 'prksTabContextIsFocused').mockReturnValue(false)
    finish(operations)
    await vi.waitFor(() => expect(shown()).toMatchObject({ effectiveWork: { title: 'New' } }))
    expect(updatePanel).not.toHaveBeenCalled()
  })

  it.each([
    ['folder', 'details', file, 1],
    ['folder', 'annotations', file, 0],
    ['playlist', 'details', list, 1],
  ] as const)('moves to its new %s after the queue is read, with %s open', async (kind, tab, move, updates) => {
    await openBeforeTheQueue(() => move('N1'))
    ctx.ui.rightPanelTab = tab
    finish(operations)
    const placed = { [`${kind}_id`]: 'N1' }
    await vi.waitFor(() => expect(shown()).toMatchObject({ work: placed, effectiveWork: placed }))
    await new Promise((resolve) => setTimeout(resolve))
    expect(updatePanel).toHaveBeenCalledTimes(updates)
  })

  it('goes away when the queue holds its deletion', async () => {
    await openBeforeTheQueue(async () => {
      await store().deleteWork!(id)
      vi.spyOn(page, 'prksResolveWorkLifecycle').mockResolvedValue(null)
    })
    finish(operations)
    await vi.waitFor(() => expect(shown()).toMatchObject({ availability: 'unavailable', lifecycle: 'pending-delete' }))
    expect(unavailable()).toBeDefined()
  })

  it('leaves the page that the user opened before the queue was read alone', async () => {
    await openBeforeTheQueue(() => rename('Old', 'New'))
    await page.prksRenderTabRoute(ctx, '#/publishers', { leaveApproved: true })
    updatePanel.mockClear()
    finish(operations)
    await new Promise((resolve) => setTimeout(resolve))
    expect(shown()).toBeUndefined()
    expect(updatePanel).not.toHaveBeenCalled()
  })

  it('keeps the known changes when the queue cannot be read', async () => {
    serve('Old')
    await rename('Old', 'New')
    await open()
    vi.spyOn(store(), 'listOperations').mockRejectedValue(new Error('closed'))
    await open()
    expect(shown()).toMatchObject({ availability: 'ready', effectiveWork: { title: 'New' } })
  })
})

describe('a new folder made from the panel of a file', () => {
  const panel = () => document.getElementById('panel-content')!

  async function createFromPanel(duringRead: () => void): Promise<unknown[]> {
    serve('Old')
    await open()
    document.body.insertAdjacentHTML('beforeend', '<div id="modal-backdrop"></div><div id="panel-content"></div>')
    Object.assign(panel().dataset, { prksOwnerTabId: 'main', prksOwnerGeneration: String(ctx.generation) })
    answers.set(`/api/works/${id}/folder-state`, () => {
      duringRead()
      return { work_id: id, folder_id: '', revision: 1 }
    })
    await finishFolderCreate('F1', ctx, () => true, { workId: id, tabId: 'main', generation: ctx.generation })
    return (await store().listOperations!()) as unknown as unknown[]
  }

  it('takes the file', async () => {
    expect(await createFromPanel(() => {})).toMatchObject([{ operation: 'SET_WORK_FOLDER', entity_id: id, payload: { folder_id: 'F1' } }])
  })

  it('does not take the file after the user left it', async () => {
    expect(await createFromPanel(() => ctx.beginRoute({ name: 'publishers' }))).toEqual([])
  })
})
