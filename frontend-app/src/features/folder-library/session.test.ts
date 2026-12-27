import '../../../../frontend/js/research-links.js'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dismissRouteSurface, readRouteSurface } from '../../route-surface/lifecycle'
import { FOLDER_LIBRARY_FILTER_KEY } from './types'
import {
  FOLDER_LIBRARY_RETAIN_SURFACE_KEY,
  presentFolderLibrary,
  registerFolderLibraryBridge,
  resetFolderLibrarySessionForTests,
} from './session'

afterEach(() => {
  resetFolderLibrarySessionForTests()
  sessionStorage.clear()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  delete window.prksVuePresentRoute
  delete window.prksVueDismissRoute
  delete window.prksFolderLibraryCatalogGlanceParts
  delete window.prksScheduleFolderLibraryGlance
  delete window.prksBindFolderOfflineState
  delete window.prksOfflineRecentlyAddedFetch
  delete window.prksOpenFolderModalFromLibrarySearch
  delete window.prksResolveOfflineRecentlyAdded
})

function host(): HTMLElement {
  const el = document.createElement('div')
  document.body.appendChild(el)
  return el
}

function owner(tabId = 'tab') {
  return { tabId, isCurrent: () => true }
}

function stubFolderLibraryWindow(): void {
  window.prksFolderLibraryCatalogGlanceParts = () => ['1 folder']
  window.prksScheduleFolderLibraryGlance = () => {}
  window.prksBindFolderOfflineState = () => {}
  window.prksOfflineRecentlyAddedFetch = async () => ({ source: 'network', value: [] })
  window.prksResolveOfflineRecentlyAdded = () => []
}

describe('Folder Library route bridge', () => {
  it('links each tab to its own pane and switches with arrows, Home and End', async () => {
    stubFolderLibraryWindow()
    const el = host()
    presentFolderLibrary({ owner: owner(), host: el, folders: [], generation: 1 })
    await nextTick()
    const folders = el.querySelector<HTMLButtonElement>('[data-tab="folders"]')!
    const recent = el.querySelector<HTMLButtonElement>('[data-tab="recently-added"]')!
    folders.focus()
    for (const [key, target] of [['ArrowLeft', recent], ['ArrowRight', folders], ['End', recent], ['Home', folders]] as const) {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
      await nextTick()
      expect(document.activeElement).toBe(target)
      expect(target.tabIndex).toBe(0)
      expect(el.querySelectorAll('[role="tab"][tabindex="0"]')).toHaveLength(1)
      const panel = el.querySelector('#' + target.getAttribute('aria-controls'))
      expect(panel?.getAttribute('aria-labelledby')).toBe(target.id)
      expect(panel?.getAttribute('aria-hidden')).toBe('false')
    }
  })

  it('opens New File from the empty state and New Folder from the toolbar', async () => {
    stubFolderLibraryWindow()
    window.prksOfflineRecentlyAddedFetch = async () => ({ source: 'server', value: [] })
    window.prksResolveOfflineRecentlyAdded = (answer) => (answer as { value: unknown[] }).value
    const openFile = vi.fn()
    vi.stubGlobal('openModal', openFile)
    const openFolder = vi.fn()
    window.prksOpenFolderModalFromLibrarySearch = openFolder
    const el = host()
    presentFolderLibrary({ owner: owner(), host: el, folders: [], generation: 1 })
    const toolbar = el.querySelector('.prks-folder-library__folders-toolbar')
    const newFolder = toolbar?.querySelector<HTMLButtonElement>('.prks-folder-library__toolbar-actions button')
    expect(newFolder?.textContent?.trim()).toBe('New Folder')
    newFolder?.click()
    expect(openFolder).toHaveBeenCalledWith('', newFolder)
    await vi.waitFor(() => expect(el.querySelector('[data-pane="folders"] [data-prks-empty-library]')).not.toBeNull())
    const emptyState = el.querySelector('[data-pane="folders"] [data-prks-empty-library]')
    const newFile = emptyState?.querySelector<HTMLButtonElement>('button')
    expect(newFile?.textContent?.trim()).toBe('New File')
    const search = toolbar?.querySelector<HTMLInputElement>('input')
    search?.focus()
    expect(document.activeElement).toBe(search)
    newFile?.click()
    expect(openFile).toHaveBeenCalledWith('work-modal', { returnFocus: newFile })
  })

  it('renders independent Main and Secondary owners', () => {
    stubFolderLibraryWindow()
    const main = owner('main')
    const secondary = owner('side')
    const mainHost = host()
    const secondaryHost = host()
    presentFolderLibrary({
      owner: main,
      host: mainHost,
      folders: [{ id: 'F1', title: 'Main folder', parent_id: null, work_count: 0, child_count: 0 }],
      generation: 2,
      shell: true,
    })
    presentFolderLibrary({
      owner: secondary,
      host: secondaryHost,
      folders: [{ id: 'F2', title: 'Side folder', parent_id: null, work_count: 0, child_count: 0 }],
      generation: 1,
      shell: false,
    })
    expect(mainHost.querySelector('[data-prks-folder-library-view]')).not.toBeNull()
    expect(mainHost.textContent).toContain('Folder Library')
    expect(mainHost.textContent).toContain('Main folder')
    expect(secondaryHost.textContent).toContain('Side folder')
    expect(readRouteSurface(main)).toMatchObject({
      name: 'folders',
      canonicalHash: '#/folders',
      ownsMainShell: true,
    })
    expect(readRouteSurface(secondary)?.ownsMainShell).toBe(false)
  })

  it('registers bridges and applies host-local early requests', () => {
    stubFolderLibraryWindow()
    const el = host()
    el.setAttribute('data-prks-vue-route-host', 'true')
    const pane = owner()
    ;(el as HTMLElement & { __prksVueRouteRequest?: object }).__prksVueRouteRequest = {
      feature: 'folder-library',
      owner: pane,
      folders: [{ id: 'F1', title: 'Early', parent_id: null, work_count: 0, child_count: 0 }],
      generation: 1,
      shell: true,
    }
    registerFolderLibraryBridge(window)
    expect(window.prksVuePresentRoute).toBeTypeOf('function')
    expect(el.textContent).toContain('Folder Library')
  })

  function beginRouteCleanups(cleanups: Set<() => void>): void {
    // Mirror tab-context: drain the set before invoking so re-arms during a
    // retain no-op survive for the next leave / failed refresh.
    const fns = Array.from(cleanups)
    cleanups.clear()
    fns.forEach((fn) => fn())
  }

  it('keeps folder filter across production-style retain refresh', async () => {
    stubFolderLibraryWindow()
    const cleanups = new Set<() => void>()
    const pane: {
      tabId: string
      isCurrent: () => boolean
      registerCleanup: (fn: () => void) => () => void
      [FOLDER_LIBRARY_RETAIN_SURFACE_KEY]?: boolean
    } = {
      tabId: 'coord',
      isCurrent: () => true,
      registerCleanup(fn: () => void) {
        cleanups.add(fn)
        return () => {
          cleanups.delete(fn)
        }
      },
    }
    const contentDiv = document.createElement('div')
    document.body.appendChild(contentDiv)
    const routeHost = document.createElement('div')
    routeHost.setAttribute('data-prks-vue-route-host', 'true')
    contentDiv.appendChild(routeHost)
    presentFolderLibrary({
      owner: pane,
      host: routeHost,
      contentRoot: contentDiv,
      folders: [{ id: 'F1', title: 'Alpha', parent_id: null, work_count: 0, child_count: 0 }],
      generation: 1,
    })
    const search = routeHost.querySelector<HTMLInputElement>('#prks-folder-library-search')
    expect(search).not.toBeNull()
    search!.value = 'alp'
    search!.dispatchEvent(new Event('input'))
    await nextTick()
    pane[FOLDER_LIBRARY_RETAIN_SURFACE_KEY] = true
    beginRouteCleanups(cleanups)
    expect(cleanups.size).toBeGreaterThan(0)
    pane[FOLDER_LIBRARY_RETAIN_SURFACE_KEY] = false
    presentFolderLibrary({
      owner: pane,
      host: routeHost,
      contentRoot: contentDiv,
      folders: [
        { id: 'F1', title: 'Alpha', parent_id: null, work_count: 0, child_count: 0 },
        { id: 'F2', title: 'Beta', parent_id: null, work_count: 0, child_count: 0 },
      ],
      generation: 2,
    })
    await nextTick()
    expect(routeHost.querySelector<HTMLInputElement>('#prks-folder-library-search')?.value).toBe('alp')
    beginRouteCleanups(cleanups)
    expect(routeHost.querySelector('[data-prks-folder-library-view]')).toBeNull()
  })

  it('re-armed cleanup dismisses retained surface after failed same-route refresh', async () => {
    stubFolderLibraryWindow()
    const cleanups = new Set<() => void>()
    const pane: {
      tabId: string
      isCurrent: () => boolean
      registerCleanup: (fn: () => void) => () => void
      [FOLDER_LIBRARY_RETAIN_SURFACE_KEY]?: boolean
    } = {
      tabId: 'coord',
      isCurrent: () => true,
      registerCleanup(fn: () => void) {
        cleanups.add(fn)
        return () => {
          cleanups.delete(fn)
        }
      },
    }
    const contentDiv = document.createElement('div')
    document.body.appendChild(contentDiv)
    const routeHost = document.createElement('div')
    routeHost.setAttribute('data-prks-vue-route-host', 'true')
    contentDiv.appendChild(routeHost)
    presentFolderLibrary({
      owner: pane,
      host: routeHost,
      contentRoot: contentDiv,
      folders: [{ id: 'F1', title: 'Alpha', parent_id: null, work_count: 0, child_count: 0 }],
      generation: 1,
    })
    expect(routeHost.querySelector('[data-prks-folder-library-view]')).not.toBeNull()
    // Same-route refresh: retain cleanup runs, then load fails before present.
    pane[FOLDER_LIBRARY_RETAIN_SURFACE_KEY] = true
    beginRouteCleanups(cleanups)
    pane[FOLDER_LIBRARY_RETAIN_SURFACE_KEY] = false
    // No presentFolderLibrary — simulate offline/effective throw.
    // Tab leave / route leave must still tear down the retained Vue tree.
    beginRouteCleanups(cleanups)
    expect(routeHost.querySelector('[data-prks-folder-library-view]')).toBeNull()
  })

  it('keeps expand and filter chrome on the owning pane', async () => {
    stubFolderLibraryWindow()
    const main = {
      tabId: 'main',
      isCurrent: () => true,
      ui: {} as { folderTree?: { expandedIds?: string[]; libraryQuery?: string } },
    }
    const side = {
      tabId: 'side',
      isCurrent: () => true,
      ui: {} as { folderTree?: { expandedIds?: string[]; libraryQuery?: string } },
    }
    const folders = [
      { id: 'parent', title: 'Parent', parent_id: null, work_count: 0, child_count: 1 },
      { id: 'child', title: 'Child', parent_id: 'parent', work_count: 0, child_count: 0 },
    ]
    const mainHost = host()
    const sideHost = host()
    presentFolderLibrary({ owner: main, host: mainHost, folders, generation: 1, shell: true })
    presentFolderLibrary({ owner: side, host: sideHost, folders, generation: 1, shell: false })
    mainHost.querySelector<HTMLButtonElement>('.prks-folder-tree__toggle')?.click()
    await nextTick()
    expect(main.ui.folderTree?.expandedIds).toEqual(['parent'])
    expect(side.ui.folderTree?.expandedIds ?? []).toEqual([])
    expect(mainHost.querySelector('.prks-folder-tree__branch')?.classList.contains('is-collapsed')).toBe(false)
    expect(sideHost.querySelector('.prks-folder-tree__branch')?.classList.contains('is-collapsed')).toBe(true)
  })

  it('does not give a new pane another panes session filter', () => {
    stubFolderLibraryWindow()
    sessionStorage.setItem(FOLDER_LIBRARY_FILTER_KEY, 'physics')
    const main = {
      tabId: 'main',
      isCurrent: () => true,
      ui: {} as { folderTree?: { libraryQuery?: string } },
    }
    const side = {
      tabId: 'side',
      isCurrent: () => true,
      ui: {} as { folderTree?: { libraryQuery?: string } },
    }
    const folders = [{ id: 'F1', title: 'Physics notes', parent_id: null, work_count: 0, child_count: 0 }]
    const mainHost = host()
    const sideHost = host()
    presentFolderLibrary({ owner: main, host: mainHost, folders, generation: 1, shell: true })
    presentFolderLibrary({ owner: side, host: sideHost, folders, generation: 1, shell: false })
    expect(mainHost.querySelector<HTMLInputElement>('#prks-folder-library-search')?.value).toBe('physics')
    expect(sideHost.querySelector<HTMLInputElement>('#prks-folder-library-search')?.value).toBe('')
    expect(sideHost.textContent).toContain('Physics notes')
    expect(main.ui.folderTree?.libraryQuery).toBe('physics')
  })

  it('keeps a restored session filter after the library unmounts', () => {
    stubFolderLibraryWindow()
    sessionStorage.setItem(FOLDER_LIBRARY_FILTER_KEY, 'physics')
    const pane = {
      tabId: 'main',
      isCurrent: () => true,
      ui: {} as { folderTree?: { libraryQuery?: string } },
    }
    const folders = [{ id: 'F1', title: 'Physics notes', parent_id: null, work_count: 0, child_count: 0 }]
    const firstHost = host()
    presentFolderLibrary({ owner: pane, host: firstHost, folders, generation: 1 })
    expect(firstHost.querySelector<HTMLInputElement>('#prks-folder-library-search')?.value).toBe('physics')
    expect(pane.ui.folderTree?.libraryQuery).toBe('physics')
    dismissRouteSurface(pane)
    sessionStorage.setItem(FOLDER_LIBRARY_FILTER_KEY, 'ethics')
    const returnHost = host()
    presentFolderLibrary({ owner: pane, host: returnHost, folders, generation: 2 })
    expect(returnHost.querySelector<HTMLInputElement>('#prks-folder-library-search')?.value).toBe('physics')
    const side = { tabId: 'side', isCurrent: () => true, ui: {} as { folderTree?: { libraryQuery?: string } } }
    const sideHost = host()
    presentFolderLibrary({ owner: side, host: sideHost, folders, generation: 1, shell: false })
    expect(sideHost.querySelector<HTMLInputElement>('#prks-folder-library-search')?.value).toBe('')
    expect(side.ui.folderTree?.libraryQuery).toBeUndefined()
  })

  it('unmounts on dismiss without affecting another owner', () => {
    stubFolderLibraryWindow()
    const a = owner('a')
    const b = owner('b')
    const aHost = host()
    const bHost = host()
    presentFolderLibrary({
      owner: a,
      host: aHost,
      folders: [{ id: 'F1', title: 'A', parent_id: null, work_count: 0, child_count: 0 }],
      generation: 1,
    })
    presentFolderLibrary({
      owner: b,
      host: bHost,
      folders: [{ id: 'F2', title: 'B', parent_id: null, work_count: 0, child_count: 0 }],
      generation: 1,
    })
    dismissRouteSurface(a)
    expect(aHost.querySelector('[data-prks-folder-library-view]')).toBeNull()
    expect(bHost.querySelector('[data-prks-folder-library-view]')).not.toBeNull()
  })
})
