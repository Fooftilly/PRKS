import '../../../../frontend/js/research-links.js'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dismissRouteSurface, readRouteSurface } from '../../route-surface/lifecycle'
import {
  presentTypeDetail,
  presentTypesIndex,
  registerTypesBridge,
  resetTypesSessionForTests,
} from './session'

afterEach(() => {
  resetTypesSessionForTests()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  delete window.prksVuePresentRoute
  delete window.prksVueDismissRoute
  delete window.prksDocTypeMeta
  delete window.prksIcon
  delete window.prksWorkBrowseModeToggleHtml
  delete window.prksWorkBrowseCollectionClass
  delete window.prksBindWorkBrowseMode
  delete window.prksReleaseLazyWorkThumbs
  delete window.prksInitLazyWorkThumbs
  delete window.prksRefreshIcons
  delete (window as Window & { prksSyncSidebarActive?: unknown }).prksSyncSidebarActive
})

function host(): HTMLElement {
  const el = document.createElement('div')
  document.body.appendChild(el)
  return el
}

function owner() {
  return {}
}

function stubBadge(): void {
  window.prksDocTypeMeta = (docType) => ({ value: String(docType), label: String(docType), color: '#a855f7', border: '#6d28d9' })
  window.prksIcon = () => '<i data-lucide="chevron-right"></i>'
}

describe('File types route bridge', () => {
  it('renders grouped index rows for each owner and does not publish shell state', () => {
    const calls: string[] = []
    ;(window as Window & { prksSyncSidebarActive?: () => void }).prksSyncSidebarActive = () => {
      calls.push('sidebar')
    }
    stubBadge()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const main = owner()
    const secondary = owner()
    const mainHost = host()
    const secondaryHost = host()
    presentTypesIndex({
      owner: main,
      host: mainHost,
      rows: [
        { value: 'book', label: 'Book', count: 2 },
        { value: 'article', label: 'Article', count: 1 },
      ],
      generation: 4,
      shell: true,
    })
    presentTypesIndex({
      owner: secondary,
      host: secondaryHost,
      rows: [{ value: 'misc', label: 'Misc', count: 3 }],
      generation: 1,
      shell: false,
    })
    expect(mainHost.querySelector('.prks-page-title')?.textContent).toBe('File Types')
    expect(mainHost.querySelector('.prks-scope-line')?.textContent).toBe('3 files')
    expect(mainHost.querySelector('a[href="#/types/book"]')?.textContent).toContain('2 files')
    expect(mainHost.querySelector('.prks-doc-type')?.textContent).toBe('book')
    expect(mainHost.querySelector('[data-prks-route="#/types/misc"]')).toBeNull()
    expect(secondaryHost.querySelector('[data-prks-route="#/types/misc"]')?.textContent).toContain('3 files')
    expect(secondaryHost.querySelector('[data-prks-route="#/types/book"]')).toBeNull()
    expect(readRouteSurface(main)).toMatchObject({
      name: 'types',
      canonicalHash: '#/types',
      ownsMainShell: true,
    })
    expect(readRouteSurface(secondary)?.ownsMainShell).toBe(false)
    expect(calls).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('groups the files by format above the document types, and opens a format', () => {
    stubBadge()
    const index = host()
    presentTypesIndex({
      owner: owner(), host: index, generation: 1,
      rows: [{ value: 'book', label: 'Book', count: 1203 }],
      formats: [{ value: 'pdf', count: 1201 }, { value: 'video', count: 2 }, { value: 'scroll', count: 1 }],
    })
    expect([...index.querySelectorAll('h2')].map((heading) => heading.textContent)).toEqual(['What it is made of', 'What kind of publication it is'])
    const cards = [...index.querySelectorAll('.types-page__format-card')]
    expect(cards.map((card) => [card.getAttribute('href'), card.textContent, card.getAttribute('aria-label')])).toEqual([
      ['#/types/format/pdf', 'PDF1,201', 'PDF, 1,201 files'], ['#/types/format/video', 'Video2', 'Video, 2 files']])

    const detail = host()
    const pane = owner()
    presentTypeDetail({ owner: pane, host: detail, format: 'video', label: 'Video', rows: [{ id: 'a', source_kind: 'video', doc_type: 'film' }], generation: 1 })
    expect(detail.querySelector('.types-page__format')?.textContent).toBe('Video')
    expect(detail.querySelector('.page-header .prks-doc-type')).toBeNull()
    expect(detail.querySelector('[data-work-id="a"] .prks-doc-type')?.textContent).toBe('film')
    expect(detail.querySelector('.types-page__search-link')?.getAttribute('href')).toBe('#/search?q=%21format+video')
    expect(readRouteSurface(pane)?.canonicalHash).toBe('#/types/format/video')
  })

  it('paints the empty index and ignores a stale generation', async () => {
    stubBadge()
    const pane = owner()
    const el = host()
    presentTypesIndex({ owner: pane, host: el, rows: [], generation: 2 })
    expect(el.querySelector('[data-prks-empty-library] h2')?.textContent).toBe('Your library is empty')
    dismissRouteSurface(pane)
    presentTypesIndex({
      owner: pane,
      host: el,
      rows: [{ value: 'book', label: 'Book', count: 1 }],
      generation: 2,
    })
    await nextTick()
    expect(el.querySelector('[data-prks-route="#/types/book"]')).toBeNull()
    presentTypesIndex({
      owner: pane,
      host: el,
      rows: [{ value: 'book', label: 'Book', count: 1 }],
      generation: 3,
    })
    expect(el.querySelector('[data-prks-route="#/types/book"]')).not.toBeNull()
    expect(el.querySelector('.types-page__list-stats')?.textContent).toBe('1 file')
  })

  it('registers the types bridge and paints the host that stored the request', () => {
    stubBadge()
    const el = host()
    const decoy = host()
    el.setAttribute('data-prks-vue-route-host', 'true')
    decoy.setAttribute('data-prks-vue-route-host', 'true')
    const pane = owner()
    ;(el as HTMLElement & { __prksVueRouteRequest?: object }).__prksVueRouteRequest = {
      feature: 'types',
      owner: pane,
      host: decoy,
      rows: [{ value: 'online', label: 'Online', count: 4 }],
      generation: 1,
      shell: true,
    }
    registerTypesBridge(window)
    expect(window.prksVuePresentRoute).toBeTypeOf('function')
    expect(window.prksVueDismissRoute).toBeTypeOf('function')
    expect((el as HTMLElement & { __prksVueRouteRequest?: unknown }).__prksVueRouteRequest).toBeUndefined()
    expect(el.querySelector('[data-prks-route="#/types/online"]')).not.toBeNull()
    expect(decoy.querySelector('[data-prks-types-index]')).toBeNull()
    expect(readRouteSurface(pane)?.name).toBe('types')
  })

  it('dismisses one owner and leaves the other mounted', () => {
    stubBadge()
    registerTypesBridge(window)
    const main = owner()
    const secondary = owner()
    const mainHost = host()
    const secondaryHost = host()
    window.prksVuePresentRoute?.({
      feature: 'types',
      owner: main,
      host: mainHost,
      rows: [{ value: 'book', label: 'Book', count: 1 }],
      generation: 2,
      shell: true,
    })
    window.prksVuePresentRoute?.({
      feature: 'type-detail',
      owner: secondary,
      host: secondaryHost,
      docType: 'article',
      label: 'Article',
      canonicalHash: '#/types/article',
      rows: [{ id: 'side', title: 'Side' }],
      offlineCached: false,
      generation: 1,
      shell: false,
    })
    window.prksVueDismissRoute?.(main)
    expect(mainHost.querySelector('[data-prks-types-index]')).toBeNull()
    expect(secondaryHost.querySelector('[data-work-id="side"]')).not.toBeNull()
    expect(readRouteSurface(secondary)).toMatchObject({
      name: 'type-detail',
      canonicalHash: '#/types/article',
      ownsMainShell: false,
    })
  })

  it('paints type detail cards without refetching and suppresses cached thumbnails', () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    stubBadge()
    window.prksWorkBrowseCollectionClass = (extra) => `card-grid ${extra || ''}`.trim()
    window.prksWorkBrowseModeToggleHtml = (id) => `<div data-mode="${id || ''}"></div>`
    const pane = owner()
    const el = host()
    presentTypeDetail({
      owner: pane,
      host: el,
      docType: 'book',
      label: 'Book',
      canonicalHash: '#/types/book',
      rows: [{ id: 'a', title: 'Ada' }],
      offlineCached: true,
      generation: 5,
      shell: true,
    })
    expect(el.querySelector('.prks-page-title')?.textContent).toBe('Files')
    const directory = el.querySelector('.page-header a[href="#/types"]')
    expect(directory?.textContent).toBe('File Types')
    expect(directory?.getAttribute('data-prks-middleclick-nav')).toBe('1')
    expect(el.querySelector('.prks-scope-line')?.textContent).toBe('1 file')
    expect(el.querySelector('.page-header .prks-doc-type')?.textContent).toBe('book')
    const actions = el.querySelector('.page-header__actions')
    expect(actions?.querySelector('[data-mode="prks-work-browse-mode-types"]')).toBeTruthy()
    expect(actions?.querySelector('[data-prks-work-selection-host]')).toBeTruthy()
    expect(el.querySelector('.types-page__detail-grid')).not.toBeNull()
    const card = el.querySelector('[data-work-id="a"]')
    expect(card).not.toBeNull()
    expect(card?.querySelector('.prks-doc-type')).toBeNull()
    expect(card?.querySelector('.work-card__thumb--empty')).not.toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(readRouteSurface(pane)?.canonicalHash).toBe('#/types/book')
  })

  it('releases lazy thumbs while they are still under the type detail root', async () => {
    stubBadge()
    const releaseLog: Array<{ id: string | null; connected: boolean; underDetail: boolean }> = []
    window.prksReleaseLazyWorkThumbs = (root) => {
      const img = root?.querySelector?.('img[data-prks-thumb-lazy]') ?? null
      if (!img || !root || typeof root.contains !== 'function' || !root.contains(img)) return
      releaseLog.push({
        id: img.closest('[data-work-id]')?.getAttribute('data-work-id') ?? img.getAttribute('data-for'),
        connected: img.isConnected,
        underDetail: !!img.closest('[data-prks-types-detail]'),
      })
    }
    const inits: string[] = []
    window.prksInitLazyWorkThumbs = (root) => {
      inits.push(root?.querySelector?.('[data-work-id]')?.getAttribute('data-work-id') || '')
    }
    const pane = owner()
    const el = host()
    presentTypeDetail({
      owner: pane,
      host: el,
      docType: 'article',
      label: 'Article',
      rows: [{ id: 'a', file_path: '/api/assets/AS-a-pdf/content' }],
      offlineCached: false,
      generation: 1,
    })
    const first = el.querySelector('img[data-prks-thumb-lazy]')
    expect(first?.closest('[data-work-id]')?.getAttribute('data-work-id')).toBe('a')
    expect(inits).toEqual(['a'])
    presentTypeDetail({
      owner: pane,
      host: el,
      docType: 'article',
      label: 'Article',
      rows: [{ id: 'b', file_path: '/api/assets/AS-b-pdf/content' }],
      offlineCached: false,
      generation: 1,
    })
    await nextTick()
    expect(releaseLog).toContainEqual({ id: 'a', connected: true, underDetail: true })
    expect(el.querySelector('[data-work-id="b"]')).not.toBeNull()
    expect(el.querySelector('[data-work-id="a"]')).toBeNull()
    dismissRouteSurface(pane)
    expect(releaseLog).toContainEqual({ id: 'b', connected: true, underDetail: true })
    presentTypeDetail({
      owner: pane,
      host: el,
      docType: 'article',
      label: 'Article',
      rows: [{ id: 'c' }],
      offlineCached: true,
      generation: 2,
    })
    expect(inits).toEqual(['a', 'b'])
    expect(el.querySelector('[data-work-id="c"]')?.querySelector('img')).toBeNull()
    expect(el.querySelector('.types-page__empty')).toBeNull()
  })

  it('paints the empty type detail collection', () => {
    stubBadge()
    const pane = owner()
    const el = host()
    presentTypeDetail({
      owner: pane,
      host: el,
      docType: 'misc',
      label: 'Misc',
      rows: [],
      generation: 1,
    })
    expect(el.querySelector('.types-page__empty')?.textContent).toBe('No files in this type yet.')
  })
})

describe('File type filter across a route refresh', () => {
  const rows = [{ id: 'a', title: 'Alpine survey' }, { id: 'b', title: 'Coastal notes' }]
  const filter = (el: HTMLElement) => el.querySelector<HTMLInputElement>('.prks-collection-filter input')
  function paint(pane: object, generation: number): HTMLElement {
    // Like the coordinator, a refresh of this feature paints into a fresh host.
    document.body.innerHTML = ''
    const el = host()
    presentTypeDetail({ owner: pane, host: el, docType: 'article', label: 'Article', rows, generation })
    return el
  }

  it('keeps the filter text when the same type is painted again and drops it after another route', async () => {
    stubBadge()
    const pane = owner()
    let el = paint(pane, 1)
    const input = filter(el)!
    input.value = 'alpine'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    el = paint(pane, 2)
    await nextTick()
    expect(filter(el)?.value).toBe('alpine')
    const shown = [...el.querySelectorAll<HTMLElement>('[data-work-id]')].filter(card => card.closest<HTMLElement>('[style*="display: none"]') == null)
    expect(shown.map(card => card.dataset.workId)).toEqual(['a'])
    presentTypesIndex({ owner: pane, host: host(), rows: [{ value: 'article', label: 'Article', count: 2 }], generation: 3 })
    el = paint(pane, 4)
    await nextTick()
    expect(filter(el)?.value).toBe('')
  })
})
