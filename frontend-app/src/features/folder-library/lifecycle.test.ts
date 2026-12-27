import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import RecentlyAddedPane from './RecentlyAddedPane.vue'
import { folderLibraryIntentsKey } from './intents'
import { resetFolderLibrarySessionForTests } from './session'

afterEach(() => {
  resetFolderLibrarySessionForTests()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

const noopIntents = {
  createFolder: () => {},
  openWorkModal: () => {},
  navigateFolder: () => {},
  switchTab: () => {},
  loadRecentlyAdded: async () => ({
    works: [],
    offlineCached: false,
    unavailable: false,
    generation: null,
    pendingGeneration: null,
    reused: false,
  }),
  toggleExpand: () => {},
  toggleExpandAll: () => {},
  bindFolderOfflineState: () => () => {},
  scheduleGlance: () => {},
  subscribeMetadataOverlay: () => () => {},
}

describe('Folder Library thumbnail lifecycle (#170)', () => {
  it('releases lazy thumbs before replacing recently-added card DOM', async () => {
    const releaseLazy = vi.fn()
    const initLazy = vi.fn()
    window.prksReleaseLazyWorkThumbs = releaseLazy
    window.prksInitLazyWorkThumbs = initLazy
    window.prksWorkBrowseCollectionClass = () => 'card-grid'

    const wrapper = mount(RecentlyAddedPane, {
      props: {
        folders: [],
        filterQuery: '',
        works: [{ id: 'W1', title: 'One' }],
        offlineCached: false,
        unavailable: false,
        loading: false,
        generation: 1,
        overlayRevision: 0,
      },
      global: {
        provide: {
          [folderLibraryIntentsKey as symbol]: noopIntents,
        },
      },
    })
    await nextTick()
    expect(initLazy).toHaveBeenCalled()
    releaseLazy.mockClear()
    initLazy.mockClear()

    await wrapper.setProps({
      works: [{ id: 'W1', title: 'One' }, { id: 'W2', title: 'Two' }],
      generation: 2,
    })
    await nextTick()
    expect(releaseLazy).toHaveBeenCalled()
    expect(initLazy).toHaveBeenCalled()
  })

  it('releases resources on unmount', async () => {
    const releaseLazy = vi.fn()
    window.prksReleaseLazyWorkThumbs = releaseLazy
    window.prksWorkBrowseCollectionClass = () => 'card-grid'

    const wrapper = mount(RecentlyAddedPane, {
      props: {
        folders: [],
        filterQuery: '',
        works: [{ id: 'W1', title: 'One' }],
        offlineCached: true,
        unavailable: false,
        loading: false,
        generation: 1,
        overlayRevision: 0,
      },
      global: {
        provide: {
          [folderLibraryIntentsKey as symbol]: noopIntents,
        },
      },
    })
    await nextTick()
    wrapper.unmount()
    expect(releaseLazy).toHaveBeenCalled()
  })

  it('re-inits lazy thumbs after cached paint so observer prune runs (#170)', async () => {
    const initLazy = vi.fn()
    window.prksReleaseLazyWorkThumbs = () => {}
    window.prksInitLazyWorkThumbs = initLazy
    window.prksWorkBrowseCollectionClass = () => 'card-grid'

    mount(RecentlyAddedPane, {
      props: {
        folders: [],
        filterQuery: '',
        works: [{ id: 'W1', title: 'One' }],
        offlineCached: true,
        unavailable: false,
        loading: false,
        generation: 1,
        overlayRevision: 0,
      },
      global: {
        provide: {
          [folderLibraryIntentsKey as symbol]: noopIntents,
        },
      },
    })
    await nextTick()
    expect(initLazy).toHaveBeenCalled()
  })

  it('announces loading without flashing a false empty state during the first fetch', async () => {
    window.prksReleaseLazyWorkThumbs = () => {}
    window.prksInitLazyWorkThumbs = () => {}
    window.prksWorkBrowseCollectionClass = () => 'card-grid'

    const wrapper = mount(RecentlyAddedPane, {
      props: {
        folders: [],
        filterQuery: '',
        works: null,
        offlineCached: false,
        unavailable: false,
        loading: true,
        generation: 1,
        overlayRevision: 0,
      },
      global: {
        provide: {
          [folderLibraryIntentsKey as symbol]: noopIntents,
        },
      },
    })
    await nextTick()
    const pane = wrapper.find('#prks-folder-library-recently-added')
    expect(pane.get('[role="status"]').text()).toContain('Loading')
    expect(pane.find('button').exists()).toBe(false)
  })

  it('repaints when overlayRevision bumps after metadata edits', async () => {
    const releaseLazy = vi.fn()
    const initLazy = vi.fn()
    window.prksReleaseLazyWorkThumbs = releaseLazy
    window.prksInitLazyWorkThumbs = initLazy
    window.prksWorkBrowseCollectionClass = () => 'card-grid'
    let overlayTitle = 'One'
    window.prksEffectiveProjectionRows = (rows) =>
      rows.map((r) => ({ ...(r as object), title: overlayTitle }))

    const wrapper = mount(RecentlyAddedPane, {
      props: {
        folders: [],
        filterQuery: '',
        works: [{ id: 'W1', title: 'One' }],
        offlineCached: false,
        unavailable: false,
        loading: false,
        generation: 1,
        overlayRevision: 0,
      },
      global: {
        provide: {
          [folderLibraryIntentsKey as symbol]: noopIntents,
        },
      },
    })
    await nextTick()
    releaseLazy.mockClear()
    initLazy.mockClear()
    overlayTitle = 'Overlay Title'
    await wrapper.setProps({ overlayRevision: 1 })
    await nextTick()
    expect(releaseLazy).not.toHaveBeenCalled()
    expect(initLazy).not.toHaveBeenCalled()
    expect(wrapper.find('#prks-folder-library-recently-added').html()).toContain('Overlay Title')
  })

  it('re-inits thumbs when overlay changes thumb identity', async () => {
    const releaseLazy = vi.fn()
    const initLazy = vi.fn()
    window.prksReleaseLazyWorkThumbs = releaseLazy
    window.prksInitLazyWorkThumbs = initLazy
    window.prksWorkBrowseCollectionClass = () => 'card-grid'
    let overlayPage = 1
    window.prksEffectiveProjectionRows = (rows) =>
      rows.map((r) => ({ ...(r as object), thumb_page: overlayPage }))

    const wrapper = mount(RecentlyAddedPane, {
      props: {
        folders: [],
        filterQuery: '',
        works: [{ id: 'W1', title: 'One', file_path: '/api/assets/AS-w1-pdf/content', thumb_page: 1 }],
        offlineCached: false,
        unavailable: false,
        loading: false,
        generation: 1,
        overlayRevision: 0,
      },
      global: {
        provide: {
          [folderLibraryIntentsKey as symbol]: noopIntents,
        },
      },
    })
    await nextTick()
    releaseLazy.mockClear()
    initLazy.mockClear()
    overlayPage = 2
    await wrapper.setProps({ overlayRevision: 1 })
    await nextTick()
    expect(releaseLazy).toHaveBeenCalled()
    expect(initLazy).toHaveBeenCalled()
  })
})
