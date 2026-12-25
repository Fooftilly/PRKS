import '../../../../frontend/js/research-links.js'
import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import RecentlyAddedPane from './RecentlyAddedPane.vue'
import { browserFolderLibraryIntents, folderLibraryIntentsKey } from './intents'

const owner = { tabId: 'tab', isCurrent: () => true }
const emptyCache = { works: null, offlineCached: false, generation: null, pendingGeneration: null }

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('Recently added shows edits that are not sent yet', () => {
  it('shows and searches the pending value and leaves the server rows as they are', async () => {
    const works = Object.freeze([Object.freeze({ id: 'W1', title: 'Paper', year: '1990' })])
    const overlay = vi.fn((rows: { id: string }[]) => rows.map((row) => ({ ...row, year: '2001' })))
    vi.stubGlobal('prksEffectiveProjectionRows', overlay)
    const wrapper = mount(RecentlyAddedPane, {
      props: {
        folders: [], filterQuery: '', works: works as never, offlineCached: false, unavailable: false,
        loading: false, generation: 1, overlayRevision: 0,
      },
      global: { provide: { [folderLibraryIntentsKey as symbol]: browserFolderLibraryIntents(owner, 1) } },
    })
    expect(overlay).toHaveBeenCalledWith([works[0]], 'recently-added')
    expect(overlay.mock.calls[0]![0]).not.toBe(works)
    expect(wrapper.text()).toContain('2001')

    await wrapper.setProps({ filterQuery: '2001' })
    expect(wrapper.text()).toContain('Paper')
    await wrapper.setProps({ filterQuery: '1990' })
    expect(wrapper.text()).not.toContain('Paper')
  })

  it('reads the waiting changes before it shows a list, also when it keeps the list in memory', async () => {
    let pending = 1
    const refresh = vi.fn(async () => { pending += 1 })
    vi.stubGlobal('prksRefreshPendingWorkMetadata', refresh)
    vi.stubGlobal('prksPendingWorkMetadataGeneration', () => pending)
    vi.stubGlobal('prksOfflineDomainGeneration', () => 7)
    vi.stubGlobal('prksOfflineRecentlyAddedFetch', async () => {
      expect(refresh).toHaveBeenCalledTimes(1)
      return { source: 'server', value: [] }
    })
    vi.stubGlobal('prksResolveOfflineRecentlyAdded', () => [{ id: 'W1', title: 'Paper' }])
    const intents = browserFolderLibraryIntents(owner, 1)
    const first = await intents.loadRecentlyAdded(false, emptyCache)
    expect(first).toMatchObject({ reused: false, generation: 7, pendingGeneration: 2 })

    expect(await intents.loadRecentlyAdded(false, first)).toMatchObject({ reused: true, pendingGeneration: 2 })
    expect(refresh).toHaveBeenCalledTimes(1)
    pending = 5
    expect(await intents.loadRecentlyAdded(false, first)).toMatchObject({ reused: true, pendingGeneration: 6 })
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('reads the waiting changes before it repaints for one of them', async () => {
    const order: string[] = []
    let changed = () => {}
    vi.stubGlobal('prksRefreshPendingWorkMetadata', async () => { order.push('read') })
    vi.stubGlobal('prksSync', { subscribe: (fn: () => void) => { changed = fn; return () => {} } })
    const painted = new Promise<void>((resolve) => {
      browserFolderLibraryIntents(owner, 1).subscribeMetadataOverlay(() => { order.push('paint'); resolve() })
    })
    changed()
    await painted
    expect(order).toEqual(['read', 'paint'])
  })
})
