import '../../../../frontend/js/research-links.js'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bundledCatalogs } from '../../i18n/catalog'
import { createI18nRuntime } from '../../i18n/runtime'
import { dismissRouteSurface, readRouteSurface } from '../../route-surface/lifecycle'
import {
  presentFolderDetail,
  registerFolderDetailBridge,
  resetFolderDetailSessionForTests,
} from './session'

/** The classic thumbnail preview hide, which Vue no longer calls. */
const classicWindow = window as Window & { prksHideWorkThumbPreview?: () => void }

afterEach(() => {
  resetFolderDetailSessionForTests()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  delete window.prksVuePresentRoute
  delete window.prksVueDismissRoute
  delete window.prksEffectiveFolderDetailWorks
  delete window.prksCommitFolderDetailSurface
  delete window.prksDeleteFolderFromDetail
  delete window.prksOpenNewFolderFromDetail
  delete window.prksFolderNavTriggerHtml
  delete window.prksMountFolderHierarchyNav
  delete window.prksReleaseWorkThumbPreview
  delete window.prksReleaseLazyWorkThumbs
  delete window.prksInitLazyWorkThumbs
  delete (window as Window & { __prksWorkThumbPreviewSource?: unknown }).__prksWorkThumbPreviewSource
  delete (window as Window & { prksSyncSidebarActive?: unknown }).prksSyncSidebarActive
})

function host(): HTMLElement {
  const el = document.createElement('div')
  document.body.appendChild(el)
  return el
}

function owner(current = true, tabId = 'tab-1') {
  let cleanup: (() => void) | null = null
  return {
    tabId,
    __prksRetainFolderDetailSurface: false,
    isCurrent: () => current,
    getEntity: () => null as { id?: string } | null,
    registerCleanup(fn: () => void) {
      cleanup = fn
    },
    runCleanup() {
      cleanup?.()
    },
  }
}

describe('Folder detail route bridge', () => {
  it('isolates Main and Secondary and does not publish shell state', () => {
    const calls: string[] = []
    ;(window as Window & { prksSyncSidebarActive?: () => void }).prksSyncSidebarActive = () => {
      calls.push('sidebar')
    }
    const commits: Array<{ id: unknown; preserve: boolean }> = []
    window.prksCommitFolderDetailSurface = (_ctx, folder, _container, options) => {
      commits.push({
        id: (folder as { id?: unknown }).id,
        preserve: options?.preserveFolderWorkspace === true,
      })
    }
    window.prksEffectiveFolderDetailWorks = () => [{ id: 'overlay' }]
    const main = owner()
    const secondary = owner()
    const mainHost = host()
    const secondaryHost = host()
    presentFolderDetail({
      owner: main,
      host: mainHost,
      folder: { id: 'main', title: 'Main notes', works: [{ id: 'raw' }], children: [] },
      offlineCached: true,
      preserveWorkspace: false,
      generation: 4,
      shell: true,
    })
    presentFolderDetail({
      owner: secondary,
      host: secondaryHost,
      folder: { id: 'side', title: 'Side notes', works: [], children: [{ id: 'c' }] },
      preserveWorkspace: true,
      generation: 1,
      shell: false,
    })
    expect(mainHost.querySelector('.prks-page-title')?.textContent).toContain('Main notes')
    expect(secondaryHost.querySelector('.prks-page-title')?.textContent).toContain('Side notes')
    expect(mainHost.querySelector('[data-work-id="overlay"]')).not.toBeNull()
    expect(mainHost.querySelector('[data-work-id="raw"]')).toBeNull()
    const mainDelete = mainHost.querySelector<HTMLButtonElement>('[data-delete-folder-id]')
    const sideDelete = secondaryHost.querySelector<HTMLButtonElement>('[data-delete-folder-id]')
    expect(mainDelete?.disabled).toBe(true)
    expect(sideDelete?.disabled).toBe(true)
    const mainReason = mainHost.querySelector(`#${mainDelete?.getAttribute('aria-describedby')}`)
    const sideReason = secondaryHost.querySelector(`#${sideDelete?.getAttribute('aria-describedby')}`)
    expect(mainReason?.textContent?.trim()).toBe('To delete this folder, first move or delete its 1 file.')
    expect(sideReason?.textContent?.trim()).toBe('To delete this folder, first move or delete its 1 subfolder.')
    expect(mainDelete?.title).toBe(mainReason?.textContent?.trim())
    expect(mainHost.querySelector('[data-prks-folder-detail-tree-host]')).not.toBeNull()
    expect(readRouteSurface(main)).toMatchObject({
      name: 'folder-detail',
      canonicalHash: '#/folders/main',
      ownsMainShell: true,
    })
    expect(readRouteSurface(secondary)).toMatchObject({
      canonicalHash: '#/folders/side',
      ownsMainShell: false,
    })
    expect(commits.map((row) => row.id)).toEqual(['main', 'side'])
    expect(commits[1]?.preserve).toBe(true)
    expect(calls).toEqual([])
  })

  it('uses the device number format for both total and filtered counts', async () => {
    vi.stubGlobal('prksI18n', createI18nRuntime({
      catalogs: bundledCatalogs(), languages: () => ['fa-IR'], storage: null,
    }))
    const main = host()
    const files = [{ id: 'one', title: 'Faust' }]
    window.prksEffectiveFolderDetailWorks = () => files
    presentFolderDetail({
      owner: owner(), host: main, folder: { id: 'f', title: 'Plays', works: files, children: [] },
      preserveWorkspace: false, generation: 1, shell: true,
    })
    const count = main.querySelector('.prks-folder-detail__files-header [role="status"]')!
    const search = main.querySelector<HTMLInputElement>('.folder-file-search')!
    expect(count.textContent).toBe('۱')
    search.value = 'missing'
    search.dispatchEvent(new Event('input'))
    await nextTick()
    expect(count.textContent).toBe('۰ of ۱')
    main.querySelector<HTMLButtonElement>('[data-prks-role="folder-clear-query"]')!.click()
    await nextTick()
    expect(search.value).toBe('')
    expect(count.textContent).toBe('۱')
  })

  it('filters by displayed card fields while preserving selection and card identity', async () => {
    const mainHost = host()
    vi.stubGlobal('prksDocTypeMeta', (type: unknown) => ({ label: type === 'phdthesis' ? 'PhD thesis' : 'Book' }))
    const files = [
      { id: 'one', title: 'Faust', author_text: 'Goethe', year: '', published_date: '2022-04-05', doc_type: 'phdthesis', status: 'In Progress', publisher: 'Meridian' },
      { id: 'two', title: 'The Tempest', doc_type: 'book' },
    ]
    window.prksEffectiveFolderDetailWorks = () => files
    presentFolderDetail({
      owner: owner(), host: mainHost, folder: { id: 'f', title: 'Plays', works: files, children: [] },
      preserveWorkspace: false, generation: 1, shell: true,
    })
    const field = mainHost.querySelector<HTMLInputElement>('.folder-file-search')!
    const selected = mainHost.querySelector<HTMLElement>('[data-work-id="one"]')!
    const selectionControl = document.createElement('input')
    selectionControl.type = 'checkbox'
    selectionControl.checked = true
    selected.append(selectionControl)
    selected.classList.add('is-selected')
    for (const [query, expected] of [
      ['goethe', 'one'], ['tempest', 'two'], ['2022', 'one'], ['PhD thesis', 'one'],
      ['phdthesis', 'one'], ['in progress', 'one'], ['meridian', 'one'], ['missing', ''],
    ]) {
      field.value = query
      field.dispatchEvent(new Event('input'))
      await nextTick()
      const shown = Array.from(mainHost.querySelectorAll<HTMLElement>('[data-work-id]')).filter((el) => el.style.display !== 'none')
      expect(shown.map((el) => el.dataset.workId).join(',')).toBe(expected)
    }
    const toolbar = mainHost.querySelector('.prks-folder-detail__files-header')!
    expect(toolbar.querySelector('[role="status"]')?.textContent).toBe('0 of 2')
    expect(mainHost.querySelector<HTMLButtonElement>('[data-delete-folder-id]')?.disabled).toBe(true)
    toolbar.querySelector<HTMLButtonElement>('[aria-label="Clear search"]')!.click()
    await nextTick()
    expect(document.activeElement).toBe(field)
    expect(field.value).toBe('')
    expect(selected.style.display).not.toBe('none')
    expect(toolbar.querySelector('[role="status"]')?.textContent).toBe('2')
    expect(mainHost.querySelector('[data-work-id="one"].is-selected input')).toBe(selectionControl)
    expect(selectionControl.checked).toBe(true)
  })

  it('keeps a retained hierarchy shell and drops a stale generation', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const released: ParentNode[] = []
    window.prksReleaseWorkThumbPreview = (root) => {
      if (root) released.push(root)
    }
    const pane = owner()
    const el = host()
    presentFolderDetail({
      owner: pane,
      host: el,
      folder: { id: 'f1', title: 'First', works: [], children: [] },
      generation: 2,
    })
    expect(el.querySelector('[data-delete-folder-id="f1"]')).not.toBeNull()
    // First Vue mount has nothing previous to release. Leave/rewrite coverage
    // is the next test: "releases preview and lazy thumbs before leave unmount".
    expect(released.length).toBe(0)
    pane.__prksRetainFolderDetailSurface = true
    pane.runCleanup()
    expect(el.querySelector('[data-prks-role="folder-detail"]')).not.toBeNull()
    pane.__prksRetainFolderDetailSurface = false
    pane.runCleanup()
    expect(el.querySelector('[data-prks-role="folder-detail"]')).toBeNull()
    presentFolderDetail({
      owner: pane,
      host: el,
      folder: { id: 'f2', title: 'Second', works: [], children: [] },
      generation: 2,
    })
    await nextTick()
    expect(el.querySelector('[data-delete-folder-id="f2"]')).toBeNull()
    presentFolderDetail({
      owner: pane,
      host: el,
      availability: 'unavailable',
      folder: null,
      folderId: 'f2',
      generation: 3,
    })
    expect(el.querySelector('[data-prks-role="offline-unavailable"]')?.textContent).toContain(
      'not available offline',
    )
    expect(el.querySelector('[data-prks-role="folder-detail"]')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('releases preview and lazy thumbs before leave unmount detaches them', () => {
    const preview = window as Window & { __prksWorkThumbPreviewSource?: Element | null }
    window.prksReleaseWorkThumbPreview = (root) => {
      const src = preview.__prksWorkThumbPreviewSource
      if (!src || !root || typeof root.contains !== 'function' || !root.contains(src)) return
      preview.__prksWorkThumbPreviewSource = null
    }
    const lazyRoots: ParentNode[] = []
    window.prksReleaseLazyWorkThumbs = (root) => {
      if (root?.querySelector?.('img[data-prks-thumb-lazy]')) lazyRoots.push(root)
    }
    const pane = owner()
    const el = host()
    presentFolderDetail({
      owner: pane,
      host: el,
      folder: { id: 'f1', title: 'First', works: [{ id: 'w1', file_path: '/api/assets/AS-w1-pdf/content' }], children: [] },
      generation: 1,
    })
    const thumb = el.querySelector('.work-card__thumb')
    expect(thumb).not.toBeNull()
    preview.__prksWorkThumbPreviewSource = thumb
    pane.runCleanup()
    expect(preview.__prksWorkThumbPreviewSource).toBeNull()
    expect(lazyRoots.length).toBeGreaterThan(0)
    expect(el.querySelector('[data-prks-role="folder-detail"]')).toBeNull()
    expect(el.querySelector('img[data-prks-thumb-lazy]')).toBeNull()
  })

  it('requests thumbnails for a server read and none for a cached one', () => {
    const init = vi.fn()
    window.prksInitLazyWorkThumbs = init
    const folder = { id: 'f1', title: 'First', works: [{ id: 'w1', file_path: '/api/assets/AS-w1-pdf/content' }], children: [] }
    const shown = [false, true].map((offlineCached) => {
      init.mockClear()
      const el = host()
      presentFolderDetail({ owner: owner(), host: el, folder, offlineCached, generation: 1 })
      return { images: el.querySelectorAll('img').length, inits: init.mock.calls.length }
    })
    expect(shown).toEqual([{ images: 1, inits: 1 }, { images: 0, inits: 0 }])
  })

  it('dismisses preview when a retained shell paints another folder', async () => {
    const preview = window as Window & { __prksWorkThumbPreviewSource?: Element | null }
    const releases: Array<{
      root: ParentNode | null | undefined
      connected: boolean
      workId: string | null
    }> = []
    window.prksReleaseWorkThumbPreview = (root) => {
      const src = preview.__prksWorkThumbPreviewSource
      const workEl = src instanceof Element ? src.closest('[data-work-id]') : null
      releases.push({
        root,
        connected: !!(src instanceof Node && src.isConnected),
        workId: workEl?.getAttribute('data-work-id') ?? null,
      })
      if (!src) return
      if (root && typeof root.contains === 'function' && root.contains(src)) {
        preview.__prksWorkThumbPreviewSource = null
      }
    }
    classicWindow.prksHideWorkThumbPreview = () => {
      preview.__prksWorkThumbPreviewSource = null
    }
    window.prksReleaseLazyWorkThumbs = () => {}
    const pane = owner()
    const el = host()
    presentFolderDetail({
      owner: pane,
      host: el,
      folder: { id: 'f1', title: 'First', works: [{ id: 'w1', file_path: '/api/assets/AS-w1-pdf/content' }], children: [] },
      generation: 1,
    })
    const thumb = el.querySelector('.work-card__thumb')
    expect(thumb).not.toBeNull()
    preview.__prksWorkThumbPreviewSource = thumb
    presentFolderDetail({
      owner: pane,
      host: el,
      folder: { id: 'f2', title: 'Second', works: [{ id: 'w2', file_path: '/api/assets/AS-w2-pdf/content' }], children: [] },
      preserveWorkspace: true,
      generation: 2,
    })
    expect(releases[0]).toEqual({ root: el, connected: true, workId: 'w1' })
    expect(preview.__prksWorkThumbPreviewSource).toBeNull()
    await nextTick()
    expect(el.querySelector('[data-work-id="w2"]')).not.toBeNull()
    expect(el.querySelector('[data-work-id="w1"]')).toBeNull()

    const afterFolderChange = releases.length
    const later = el.querySelector('.work-card__thumb')
    preview.__prksWorkThumbPreviewSource = later
    presentFolderDetail({
      owner: pane,
      host: el,
      folder: { id: 'f2', title: 'Second', works: [{ id: 'w2', file_path: '/api/assets/AS-w2-pdf/content' }], children: [] },
      preserveWorkspace: true,
      generation: 3,
    })
    expect(releases).toHaveLength(afterFolderChange)
    expect(preview.__prksWorkThumbPreviewSource).toBe(later)
  })

  it('leaves the current Folder DOM and preview when a stale different-folder generation arrives', () => {
    const preview = window as Window & { __prksWorkThumbPreviewSource?: Element | null }
    const released: ParentNode[] = []
    window.prksReleaseWorkThumbPreview = (root) => {
      if (root) released.push(root)
      const src = preview.__prksWorkThumbPreviewSource
      if (!src || !root || typeof root.contains !== 'function' || !root.contains(src)) return
      preview.__prksWorkThumbPreviewSource = null
    }
    window.prksReleaseLazyWorkThumbs = () => {}
    const pane = owner()
    const el = host()
    presentFolderDetail({
      owner: pane,
      host: el,
      folder: { id: 'f-b', title: 'Folder B', works: [{ id: 'w-b', file_path: '/api/assets/AS-wb-pdf/content' }], children: [] },
      generation: 6,
    })
    const thumb = el.querySelector('.work-card__thumb')
    expect(thumb).not.toBeNull()
    preview.__prksWorkThumbPreviewSource = thumb
    presentFolderDetail({
      owner: pane,
      host: el,
      folder: { id: 'f-a', title: 'Folder A', works: [{ id: 'w-a', file_path: '/api/assets/AS-wa-pdf/content' }], children: [] },
      preserveWorkspace: true,
      generation: 5,
    })
    expect(released).toEqual([])
    expect(preview.__prksWorkThumbPreviewSource).toBe(thumb)
    expect(el.querySelector('[data-work-id="w-b"]')).not.toBeNull()
    expect(el.querySelector('[data-work-id="w-a"]')).toBeNull()
    expect(el.querySelector('.prks-page-title')?.textContent).toContain('Folder B')
    expect(readRouteSurface(pane)).toMatchObject({
      name: 'folder-detail',
      canonicalHash: '#/folders/f-b',
      generation: 6,
      mounted: true,
    })
  })

  it('does not release another pane preview when this host paints another folder', () => {
    const preview = window as Window & { __prksWorkThumbPreviewSource?: Element | null }
    window.prksReleaseWorkThumbPreview = (root) => {
      const src = preview.__prksWorkThumbPreviewSource
      if (!src || !root || typeof root.contains !== 'function' || !root.contains(src)) return
      preview.__prksWorkThumbPreviewSource = null
    }
    window.prksReleaseLazyWorkThumbs = () => {}
    const main = owner()
    const side = owner()
    const mainHost = host()
    const sideHost = host()
    presentFolderDetail({
      owner: main,
      host: mainHost,
      folder: { id: 'f1', title: 'Main', works: [{ id: 'w1', file_path: '/api/assets/AS-w1-pdf/content' }], children: [] },
      generation: 1,
    })
    const thumb = mainHost.querySelector('.work-card__thumb')
    expect(thumb).not.toBeNull()
    preview.__prksWorkThumbPreviewSource = thumb
    presentFolderDetail({
      owner: side,
      host: sideHost,
      folder: { id: 'side-a', title: 'Side A', works: [], children: [] },
      generation: 1,
      shell: false,
    })
    expect(preview.__prksWorkThumbPreviewSource).toBe(thumb)
    presentFolderDetail({
      owner: side,
      host: sideHost,
      folder: { id: 'side-b', title: 'Side B', works: [], children: [] },
      preserveWorkspace: true,
      generation: 2,
      shell: false,
    })
    expect(preview.__prksWorkThumbPreviewSource).toBe(thumb)
  })

  it('retries a failed hierarchy load in place only once while pending', async () => {
    const pane = owner()
    const el = host()
    presentFolderDetail({
      owner: pane,
      host: el,
      folder: { id: 'f1', title: 'First', works: [], children: [] },
      generation: 1,
    })
    const tree = el.querySelector('[data-prks-folder-detail-tree-host]') as HTMLElement & {
      __prksApplyFolderDetailTree?: (value: unknown) => void
    }
    const load = vi.fn(async (..._args: unknown[]) => {})
    window.prksFillFolderDetailTree = load
    try {
      tree.__prksApplyFolderDetailTree?.({ status: 'error' })
      await nextTick()
      const retry = tree.querySelector<HTMLButtonElement>('button')!
      retry.focus()
      retry.click()
      retry.click()
      await nextTick()
      expect(load).toHaveBeenCalledTimes(1)
      expect(load.mock.calls[0]?.[3]).toEqual({ force: true })
      expect(tree.querySelector('button')).toBeNull()
      expect(document.activeElement).toBe(tree)
      tree.__prksApplyFolderDetailTree?.({ status: 'error' })
      await nextTick()
      expect(tree.querySelector('button')).toBeTruthy()
    } finally {
      delete window.prksFillFolderDetailTree
    }
  })

  it('drops the hierarchy host callback when the route unmounts', async () => {
    const pane = owner()
    const el = host()
    presentFolderDetail({
      owner: pane,
      host: el,
      folder: { id: 'f1', title: 'First', works: [], children: [] },
      generation: 1,
    })
    const tree = el.querySelector('[data-prks-folder-detail-tree-host]') as HTMLElement & {
      __prksApplyFolderDetailTree?: (value: unknown) => void
    }
    expect(typeof tree.__prksApplyFolderDetailTree).toBe('function')
    const stale = tree.__prksApplyFolderDetailTree
    dismissRouteSurface(pane)
    await nextTick()
    expect(tree.__prksApplyFolderDetailTree).toBeUndefined()
    expect(() => stale?.({ status: 'ready', rows: [], selectedId: 'gone', selectionOnly: false })).not.toThrow()
    expect(el.querySelector('[data-prks-role="folder-detail"]')).toBeNull()
  })

  it('sends delete and new-folder through the canonical wrappers', async () => {
    const deleted: string[] = []
    const opened: unknown[] = []
    window.prksDeleteFolderFromDetail = async (id) => {
      deleted.push(id)
    }
    window.prksOpenNewFolderFromDetail = (folder) => {
      opened.push(folder.title)
    }
    const pane = owner()
    pane.getEntity = () => ({ id: 'f1' })
    const el = host()
    presentFolderDetail({
      owner: pane,
      host: el,
      folder: { id: 'f1', title: 'Empty', description: '', works: [], children: [] },
      generation: 1,
    })
    const create = el.querySelector<HTMLButtonElement>('.prks-folder-detail__header [data-prks-role="folder-detail-new-folder"]')!
    expect(create.textContent).toContain('New subfolder')
    expect(el.textContent).toContain('No files in this folder yet.')
    create.click()
    const remove = el.querySelector<HTMLButtonElement>('[data-delete-folder-id]')
    expect(remove?.disabled).toBe(false)
    expect(remove?.hasAttribute('aria-describedby')).toBe(false)
    remove?.click()
    await nextTick()
    expect(opened).toEqual(['Empty'])
    expect(deleted).toEqual(['f1'])
    expect(el.textContent).toContain('No description provided.')
  })

  it('gives each pane its own Delete Folder reason for one folder', () => {
    const folder = { id: 'f1', title: 'Shared', works: [{ id: 'w1' }], children: [] }
    const left = host()
    const right = host()
    presentFolderDetail({ owner: owner(true, 'tab-main'), host: left, folder, generation: 1 })
    presentFolderDetail({ owner: owner(true, 'tab-side'), host: right, folder, generation: 1 })
    const leftId = left.querySelector('[data-delete-folder-id]')?.getAttribute('aria-describedby')
    const rightId = right.querySelector('[data-delete-folder-id]')?.getAttribute('aria-describedby')
    expect(leftId).toBeTruthy()
    expect(leftId).not.toBe(rightId)
    expect(document.querySelectorAll(`#${leftId}`)).toHaveLength(1)
  })

  it('keeps Delete Folder disabled with counted reasons while the folder holds anything', async () => {
    const deleted: string[] = []
    window.prksDeleteFolderFromDetail = async (id) => {
      deleted.push(id)
    }
    const el = host()
    presentFolderDetail({
      owner: owner(),
      host: el,
      folder: { id: 'f1', title: 'Full', works: [{ id: 'w1' }, { id: 'w2' }, { id: 'w3' }],
        children: [{ id: 'c1' }, { id: 'c2' }] },
      generation: 1,
    })
    const remove = el.querySelector<HTMLButtonElement>('[data-delete-folder-id]')
    expect(remove?.disabled).toBe(true)
    expect(el.querySelector(`#${remove?.getAttribute('aria-describedby')}`)?.textContent?.trim())
      .toBe('To delete this folder, first move or delete its 2 subfolders and 3 files.')
    remove?.click()
    await nextTick()
    expect(deleted).toEqual([])
  })

  it('rebinds hierarchy nav when its projection changes inside the same generation', async () => {
    let shell = '<div class="prks-folder-nav__band">one</div>'
    window.prksFolderNavTriggerHtml = () => shell
    const commits: string[] = []
    const mounts: string[] = []
    window.prksCommitFolderDetailSurface = () => {
      commits.push('commit')
    }
    window.prksMountFolderHierarchyNav = (_ctx, _folder, container) => {
      mounts.push(container?.querySelector?.('[data-prks-role="folder-hierarchy-nav"]')?.textContent || '')
    }
    const pane = owner()
    const el = host()
    presentFolderDetail({
      owner: pane,
      host: el,
      folder: { id: 'f1', title: 'First', works: [], children: [] },
      generation: 4,
    })
    expect(commits).toEqual(['commit'])
    expect(mounts).toEqual([])
    expect(el.querySelector('[data-prks-role="folder-hierarchy-nav"]')?.textContent).toBe('one')
    shell = '<div class="prks-folder-nav__band">two</div>'
    presentFolderDetail({
      owner: pane,
      host: el,
      folder: { id: 'f1', title: 'First', parent: { id: 'p', title: 'Parent' }, works: [], children: [] },
      preserveWorkspace: false,
      generation: 4,
    })
    await nextTick()
    expect(el.querySelector('[data-prks-role="folder-hierarchy-nav"]')?.textContent).toBe('two')
    expect(mounts).toEqual(['two'])
    expect(commits).toEqual(['commit'])
    shell = '<div class="prks-folder-nav__band">three</div>'
    presentFolderDetail({
      owner: pane,
      host: el,
      folder: { id: 'f1', title: 'Renamed', works: [], children: [] },
      generation: 5,
    })
    await nextTick()
    expect(commits).toEqual(['commit', 'commit'])
    expect(mounts).toEqual(['two'])
    expect(el.querySelector('[data-prks-role="folder-hierarchy-nav"]')?.textContent).toBe('three')
  })

  it('paints not-found without the hierarchy shell', () => {
    const pane = owner()
    const el = host()
    presentFolderDetail({
      owner: pane,
      host: el,
      availability: 'not-found',
      folder: null,
      folderId: 'missing',
      generation: 1,
    })
    expect(el.querySelector('.prks-inline-message--error')?.textContent).toBe('Folder not found.')
    expect(el.querySelector('[data-prks-role="folder-detail"]')).toBeNull()
    expect(readRouteSurface(pane)?.canonicalHash).toBe('#/folders/missing')
  })

  it('registers the folder-detail bridge on the host that stored the request', () => {
    const el = host()
    const decoy = host()
    el.setAttribute('data-prks-vue-route-host', 'true')
    decoy.setAttribute('data-prks-vue-route-host', 'true')
    const pane = owner()
    ;(el as HTMLElement & { __prksVueRouteRequest?: object }).__prksVueRouteRequest = {
      feature: 'folder-detail',
      owner: pane,
      host: decoy,
      availability: 'ready',
      folder: { id: 'early', title: 'Early', works: [], children: [] },
      generation: 1,
      shell: true,
    }
    registerFolderDetailBridge(window)
    expect(window.prksVuePresentRoute).toBeTypeOf('function')
    expect((el as HTMLElement & { __prksVueRouteRequest?: unknown }).__prksVueRouteRequest).toBeUndefined()
    expect(el.querySelector('.prks-page-title')?.textContent).toContain('Early')
    expect(decoy.querySelector('[data-prks-folder-detail-view]')).toBeNull()
  })

  it('dismisses one owner and leaves the other mounted', () => {
    registerFolderDetailBridge(window)
    const main = owner()
    const secondary = owner()
    const mainHost = host()
    const secondaryHost = host()
    window.prksVuePresentRoute?.({
      feature: 'folder-detail',
      owner: main,
      host: mainHost,
      folder: { id: 'main', title: 'Main', works: [], children: [] },
      generation: 2,
      shell: true,
    })
    window.prksVuePresentRoute?.({
      feature: 'folder-detail',
      owner: secondary,
      host: secondaryHost,
      folder: { id: 'side', title: 'Side', works: [], children: [] },
      generation: 1,
      shell: false,
    })
    dismissRouteSurface(main)
    expect(mainHost.querySelector('[data-prks-folder-detail-view]')).toBeNull()
    expect(secondaryHost.querySelector('.prks-page-title')?.textContent).toContain('Side')
  })
})
