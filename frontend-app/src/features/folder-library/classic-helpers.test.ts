import '../../../../frontend/js/research-links.js'
import '../../../../frontend/js/components/folders.js'
import '../../../../frontend/js/components/work-cards.js'
import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dismissRouteSurface } from '../../route-surface/lifecycle'
import { presentFolderLibrary, resetFolderLibrarySessionForTests } from './session'

/** The Folder Library with the page's own folder and Work card scripts. */

const BROWSE_MODE_KEY = 'prks.ui.workBrowseMode'
const FOLDERS = [{ id: 'F1', title: 'Alpha', parent_id: null, work_count: 2, child_count: 0 }]
const ADDED = [
  { id: 'W1', title: 'One', file_path: '/api/assets/one.pdf', created_at: '2026-09-05 10:00:00' },
  { id: 'W2', title: 'Two', file_path: '/api/assets/two.pdf', created_at: '2026-09-04 10:00:00' },
]
const saved: Partial<Record<keyof Window, unknown>> = {}
const REPLACED = ['openModal', 'prksInitLazyWorkThumbs', 'prksBindFolderOfflineState'] as const
let added: { source: string; value: unknown[] }

beforeEach(() => {
  for (const name of REPLACED) saved[name] = window[name]
  added = { source: 'server', value: ADDED }
  window.prksBindFolderOfflineState = () => {}
  window.prksOfflineRecentlyAddedFetch = async () => added
  window.prksResolveOfflineRecentlyAdded = (read) => (read as typeof added).value
})

afterEach(() => {
  resetFolderLibrarySessionForTests()
  document.body.innerHTML = ''
  sessionStorage.clear()
  localStorage.clear()
  Object.assign(window, saved)
  delete window.prksOfflineRecentlyAddedFetch
  delete window.prksResolveOfflineRecentlyAdded
  delete window.prksOfflineDomainGeneration
  delete window.prksEffectiveProjectionRows
  delete window.prksSync
})

function pane(tabId: string) {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const owner = { tabId, isCurrent: () => true }
  presentFolderLibrary({ owner, host: el, contentRoot: el, folders: FOLDERS, generation: 1 })
  const find = <T extends HTMLElement>(selector: string) => el.querySelector<T>(selector)!
  return {
    el,
    owner,
    find,
    glance: () => find('.prks-page-summary').textContent,
    collection: () => find('#prks-folder-library-recently-added'),
    async openAdded() {
      find('[data-tab="recently-added"]').click()
      await flushPromises()
    },
  }
}

describe('Folder Library with the classic helpers', () => {
  it('counts the rows of its own pane in the glance line', async () => {
    const main = pane('main')
    await main.openAdded()
    await main.find('[data-tab="folders"]').click()
    const side = pane('side')
    await flushPromises()
    expect(side.glance()).not.toContain('recently added')
    presentFolderLibrary({ owner: main.owner, host: main.el, contentRoot: main.el, folders: FOLDERS, generation: 2 })
    await flushPromises()
    expect(main.glance()).toContain('2 recently added')
    expect(side.glance()).not.toContain('recently added')
  })

  it('gives the dashboard state back to the pane that stays', () => {
    const main = pane('main')
    const side = pane('side')
    expect(window.__prksFolderDashboardState?.container).toBe(side.el)
    dismissRouteSurface(side.owner)
    expect(window.__prksFolderDashboardState?.container).toBe(main.el)
    dismissRouteSurface(main.owner)
    expect(window.__prksFolderDashboardState).toBeUndefined()
  })

  it('switches every file collection on the page between cards and list, and remembers it', async () => {
    const main = pane('main')
    const side = pane('side')
    await main.openAdded()
    await side.openAdded()
    const lists = () => [main, side].map((p) => p.collection().classList.contains('work-browse-collection--list'))
    expect(lists()).toEqual([false, false])
    main.find('.work-browse-mode [data-value="List"]').click()
    expect(lists()).toEqual([true, true])
    expect(side.find('.work-browse-mode [data-value="List"]').getAttribute('aria-checked')).toBe('true')
    expect(localStorage.getItem(BROWSE_MODE_KEY)).toBe('list')
    const later = pane('later')
    await later.openAdded()
    expect(later.collection().classList.contains('work-browse-collection--list')).toBe(true)
  })

  it('says when each file was added', async () => {
    const main = pane('main')
    await main.openAdded()
    const card = main.find('[data-work-id="W1"]')
    expect(card.querySelector('.work-card__date')?.textContent).toMatch(/2026/)
    expect(card.querySelector('.work-card__context')?.getAttribute('title')).toMatch(/^Added .*2026/)
  })

  it('offers a new file in an empty library, and only a clear button for a search with no match', async () => {
    const open = vi.fn()
    window.openModal = open
    added = { source: 'server', value: [] }
    const main = pane('main')
    await main.openAdded()
    expect(main.collection().textContent).toContain('Your library is empty')
    const button = main.collection().querySelector<HTMLButtonElement>('[data-prks-empty-library] button')!
    button.click()
    expect(open).toHaveBeenCalledWith('work-modal', { returnFocus: button })

    vi.useFakeTimers()
    try {
      const search = main.find<HTMLInputElement>('#prks-folder-library-files-search')
      search.value = 'zebra'
      search.dispatchEvent(new Event('input'))
      await vi.advanceTimersByTimeAsync(200)
    } finally {
      vi.useRealTimers()
    }
    expect(main.collection().textContent).toContain('No files match your search.')
    expect([...main.collection().querySelectorAll('button')].map((b) => b.textContent?.trim())).toEqual(['Clear search'])
  })

  it('shows a metadata edit that is saved here before the server has it', async () => {
    let title = 'One'
    let changed = () => {}
    window.prksEffectiveProjectionRows = (rows) => (rows as typeof ADDED).map((row) => ({ ...row, title }))
    window.prksSync = { subscribe: (fn: () => void) => ((changed = fn), () => {}) } as unknown as typeof window.prksSync
    const main = pane('main')
    await main.openAdded()
    title = 'Renamed here'
    changed()
    await flushPromises()
    expect(main.find('[data-work-id="W1"] .card-title').textContent).toBe('Renamed here')
  })

  it('asks for thumbnails only when the list comes from the server, and drops old ones either way', async () => {
    let generation = 1
    window.prksOfflineDomainGeneration = () => generation
    added = { source: 'cache', value: ADDED }
    const init = vi.fn()
    window.prksInitLazyWorkThumbs = init
    const main = pane('main')
    await main.openAdded()
    expect(main.collection().querySelectorAll('.work-card__thumb--empty')).toHaveLength(2)
    expect(main.collection().querySelector('[data-prks-thumb-lazy]')).toBeNull()
    expect(init).toHaveBeenCalledWith(main.collection())

    added = { source: 'server', value: ADDED }
    generation = 2
    const waiting: number[] = []
    init.mockImplementation((root: HTMLElement) => waiting.push(root.querySelectorAll('[data-prks-thumb-lazy]').length))
    await main.openAdded()
    expect(waiting.at(-1)).toBe(2)
  })
})
