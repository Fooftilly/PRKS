import '../../../frontend/js/research-links.js'
import '../../../frontend/js/components/work-cards.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { presentFolderDetail } from '../features/folder-detail/session'
import { presentPersonDetail } from '../features/people/session'
import { presentProgress } from '../features/progress/session'
import { presentRecent } from '../features/recent/session'
import { presentSavedViewDetail } from '../features/saved-views/session'
import { presentSearch } from '../features/search/session'
import { presentTypeDetail } from '../features/types/session'
import { resetRouteSurfaceForTests, type RouteSurfaceOwner } from '../route-surface/lifecycle'

/** Every page that lists files, with the page's own Work card script. */

const rows = [{ id: 'W1', title: 'One', status: 'Paused', file_path: '/api/assets/one.pdf' }]
const search = { mode: 'all' as const, q: 'x', tag: '', author: '', publisher: '', copy_kind: '' as const, copy_place: '' }
const view = { id: 'V1', name: 'View', search, revision: 1, created_at: '', updated_at: '' }
type Owner = RouteSurfaceOwner & { tabId: string; isCurrent: () => boolean; ui?: undefined }
const PAGES: Record<string, (target: { owner: Owner; host: HTMLElement }) => void> = {
  recent: (target) => presentRecent({ ...target, rows, generation: 1 }),
  progress: (target) => presentProgress({ ...target, status: 'Paused', rows, generation: 1 }),
  type: (target) => presentTypeDetail({ ...target, docType: 'book', label: 'Book', rows, generation: 1 }),
  search: (target) => presentSearch({ ...target, request: { q: 'x', any: '1' }, rows, generation: 1 }),
  'saved view': (target) =>
    presentSavedViewDetail({ ...target, availability: 'ready', view, searchHash: '#/search?q=x', rows, generation: 1 }),
  folder: (target) =>
    presentFolderDetail({ ...target, folder: { id: 'F1', title: 'Folder', works: rows, children: [] }, generation: 1 }),
  person: (target) => presentPersonDetail({ ...target, person: { id: 'P1', last_name: 'P', works: rows }, generation: 1 }),
}

/** Pages with a Cards / List switch. */
const SWITCHED = ['recent', 'progress', 'type', 'search', 'saved view', 'folder']

const classic = { init: window.prksInitLazyWorkThumbs, release: window.prksReleaseLazyWorkThumbs }

beforeEach(() => {
  window.prksInitLazyWorkThumbs = vi.fn()
})

afterEach(() => {
  resetRouteSurfaceForTests()
  document.body.innerHTML = ''
  localStorage.clear()
  window.prksInitLazyWorkThumbs = classic.init
  window.prksReleaseLazyWorkThumbs = classic.release
})

function open(page: string): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  PAGES[page]({ owner: { tabId: page, isCurrent: () => true }, host })
  return host
}

describe('file lists with the classic Work card helpers', () => {
  it.each(Object.keys(PAGES))('%s loads the thumbnails of its own cards and releases them on leave', (page) => {
    const host = open(page)
    const card = host.querySelector('[data-work-id="W1"]')!
    const roots = vi.mocked(window.prksInitLazyWorkThumbs!).mock.calls.map(([root]) => root as HTMLElement)
    expect(roots.some((root) => host.contains(root) && root.contains(card))).toBe(true)
    const release = vi.fn()
    window.prksReleaseLazyWorkThumbs = release
    resetRouteSurfaceForTests()
    expect(release.mock.calls.some(([root]) => (root as HTMLElement).contains(card))).toBe(true)
  })

  it('shows a thumbnail that cannot load as failed', () => {
    window.prksInitLazyWorkThumbs = classic.init
    const thumb = open('recent').querySelector('.work-card__thumb')!
    expect(thumb.getAttribute('data-prks-thumb-state')).toBe('loading')
    thumb.querySelector('img')!.dispatchEvent(new Event('error'))
    expect(thumb.getAttribute('data-prks-thumb-state')).toBe('error')
    expect(thumb.classList.contains('work-card__thumb--error')).toBe(true)
    expect(thumb.querySelector('img')).toBeNull()
  })

  it.each(SWITCHED)('%s switches to a list with every other open page', (page) => {
    const host = open(page)
    const other = open(page === 'recent' ? 'progress' : 'recent')
    const isList = (root: HTMLElement) =>
      root.querySelector('[data-work-id="W1"]')!.closest('.work-browse-collection')?.classList.contains('work-browse-collection--list')
    expect([isList(host), isList(other)]).toEqual([false, false])
    host.querySelector<HTMLElement>('.work-browse-mode [data-value="List"]')!.click()
    expect([isList(host), isList(other)]).toEqual([true, true])
    expect(isList(open(page))).toBe(true)
  })
})
