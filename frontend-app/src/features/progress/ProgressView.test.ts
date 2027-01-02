import '../../../../frontend/js/research-links.js'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { presentProgress, resetProgressSessionForTests } from './session'
import { WORK_STATUSES } from '../../domain/work-status'

afterEach(() => {
  resetProgressSessionForTests()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  delete window.prksWorkBrowseModeToggleHtml
  delete window.prksWorkBrowseCollectionClass
  delete window.prksBindWorkBrowseMode
  delete window.prksAbstractExcerpt
})

function host(): HTMLElement {
  const el = document.createElement('div')
  el.setAttribute('data-prks-progress-host', 'true')
  document.body.appendChild(el)
  return el
}

function owner(): Record<string, unknown> {
  return {}
}

function installBrowseChrome() {
  window.prksWorkBrowseModeToggleHtml = () =>
    '<div class="work-browse-mode" data-prks-role="work-browse-mode"></div>'
  window.prksWorkBrowseCollectionClass = () => 'work-browse-collection work-browse-collection--cards card-grid'
  window.prksBindWorkBrowseMode = () => {}
}

describe('ProgressView', () => {
  it('links every status in sidebar order with current counts, including empty groups', async () => {
    const el = host()
    const pane = owner()
    const rows = [
      { id: 'a', status: 'In Progress' },
      { id: 'b', status: 'In Progress' },
      { id: 'c', status: 'Paused' },
    ]
    presentProgress({ owner: pane, host: el, status: 'Planned', rows, generation: 1 })
    const links = Array.from(el.querySelectorAll('nav a'))
    const names = ['Not Started', 'Planned', 'In Progress', 'Paused', 'Completed']
    expect(links.map((link) => link.getAttribute('href'))).toEqual(
      names.map((name) => '#/progress?status=' + encodeURIComponent(name)),
    )
    expect(links.map((link) => link.getAttribute('aria-label'))).toEqual([
      'Not Started · 0 files', 'Planned · 0 files', 'In Progress · 2 files', 'Paused · 1 file', 'Completed · 0 files',
    ])
    expect(el.querySelectorAll('nav [aria-current="page"]')).toHaveLength(1)
    expect(links[1].getAttribute('aria-current')).toBe('page')

    presentProgress({ owner: pane, host: el, status: 'Paused', rows: rows.slice(2), offlineCached: true, generation: 2 })
    await nextTick()
    expect(el.querySelector('nav [aria-current]')?.getAttribute('aria-label')).toBe('Paused · 1 file')
    expect(el.querySelector('nav a[href$="In%20Progress"]')?.getAttribute('aria-label')).toBe('In Progress · 0 files')
  })

  it('narrows the files by format and document type, with the number of each', async () => {
    installBrowseChrome()
    vi.stubGlobal('PRKS_DOC_TYPES', ['film', 'book', 'article'].map((value) => ({ value, label: value })))
    vi.stubGlobal('prksNormalizeDocType', (type: unknown) => String(type || 'misc'))
    const el = host()
    const rows = [
      { id: 'a', status: 'Planned', source_kind: 'video', doc_type: 'film' },
      { id: 'b', status: 'Planned', source_kind: 'video_file', doc_type: 'book' },
      { id: 'c', status: 'Planned', source_kind: 'pdf', doc_type: 'book' },
      { id: 'd', status: 'Paused', source_kind: 'audio', doc_type: 'article' },
    ]
    presentProgress({ owner: owner(), host: el, status: 'Planned', rows, offlineCached: true, generation: 1 })
    const select = (role: string) => el.querySelector<HTMLSelectElement>(`[data-prks-role=${role}]`)!
    const options = (role: string) => [...select(role).options].map((option) => option.text)
    const shown = () => [...el.querySelectorAll<HTMLElement>('[data-work-id]')]
      .filter((card) => !card.closest('[style*="display: none"]')).map((card) => card.dataset.workId).join()
    const choose = async (role: string, value: string) => {
      select(role).value = value
      select(role).dispatchEvent(new Event('change'))
      await nextTick()
    }
    expect(options('format-filter')).toEqual(['Any format', 'PDF (1)', 'Video (2)'])
    expect(options('type-filter')).toEqual(['Any document type', 'film (1)', 'book (2)'])
    await choose('format-filter', 'video')
    expect(shown()).toBe('a,b')
    await choose('type-filter', 'book')
    expect(shown()).toBe('b')
    await choose('format-filter', '')
    expect(shown()).toBe('b,c')
  })

  it('narrows the active status in place without changing status totals', async () => {
    installBrowseChrome()
    const el = host()
    const pane = owner()
    const rows = [
      { id: 'a', title: 'Shore', status: 'Paused' },
      { id: 'b', title: 'Survey', author_text: 'Kovac', status: 'Paused' },
      { id: 'c', title: 'Study', status: 'Planned' },
    ]
    const show = (status: 'Paused' | 'Planned', generation: number) =>
      presentProgress({ owner: pane, host: el, status, rows, offlineCached: true, generation })
    show('Paused', 1)
    const input = el.querySelector<HTMLInputElement>('input[type=search]')!
    const apply = async (value: string) => {
      input.value = value
      input.dispatchEvent(new Event('input'))
      await nextTick()
    }
    const shown = () => [...el.querySelectorAll<HTMLElement>('[data-work-id]')].map((card) => card.dataset.workId).join()
    await apply(' KOVAC ')
    expect(shown()).toBe('b')
    expect(el.querySelector('.progress-nav [aria-current] .progress-nav__count')?.textContent).toBe('2')
    expect(el.querySelector('.prks-scope-line')?.textContent).toContain('1 of 2')
    await apply('Study')
    expect(el.textContent).toContain('No files match')
    expect(el.textContent).not.toContain('No files with this progress')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await nextTick()
    expect(shown()).toBe('a,b')
    await apply('Shore')
    show('Planned', 2)
    await nextTick()
    expect(el.querySelector('input[type=search]')).toBeNull()
    expect(shown()).toBe('c')
  })

  it('folds the filter the same way as every other name filter', async () => {
    installBrowseChrome()
    const el = host()
    const rows = [
      { id: 'a', title: 'Straße', status: 'Paused' },
      { id: 'b', title: 'Survey', status: 'Paused' },
    ]
    presentProgress({ owner: owner(), host: el, status: 'Paused', rows, offlineCached: true, generation: 1 })
    const input = el.querySelector<HTMLInputElement>('input[type=search]')!
    input.value = 'STRASSE'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect([...el.querySelectorAll<HTMLElement>('[data-work-id]')].map((card) => card.dataset.workId)).toEqual(['a'])
  })

  it('renders each status, alphabetical cards, the file count, and the empty state', async () => {
    installBrowseChrome()
    const el = host()
    const pane = owner()
    const rows = [
      { id: 'b', title: 'b', status: 'Paused', abstract_excerpt: 'second', file_path: '/api/assets/AS-b-pdf/content' },
      { id: 'a', title: 'A', status: 'Paused', abstract_excerpt: 'first', file_path: '/api/assets/AS-a-pdf/content' },
      { id: 'other', title: 'Other', status: 'Planned', abstract_excerpt: 'no' },
    ]
    presentProgress({ owner: pane, host: el, status: 'Paused', rows, offlineCached: false, generation: 1 })
    expect(el.querySelector('.prks-page-title')?.textContent).toBe('Paused')
    expect(el.querySelector('.prks-scope-line')?.textContent).toBe('2 files')
    expect(Array.from(el.querySelectorAll('[data-work-id]')).map((node) => node.getAttribute('data-work-id'))).toEqual([
      'a',
      'b',
    ])
    expect(el.querySelector('[data-work-id="a"] .work-card__thumb--empty')).toBeNull()
    const actions = el.querySelector('.page-header__actions')
    expect(actions?.querySelector('[data-prks-role="work-browse-mode"]')).toBeTruthy()
    const selection = actions?.querySelector('[data-prks-work-selection-host]')
    expect(selection).toBeTruthy()
    expect(el.querySelector('.work-browse-collection--cards')).not.toBeNull()

    for (const status of WORK_STATUSES) {
      presentProgress({
        owner: pane,
        host: el,
        status,
        rows: [{ id: status, title: 'Only', status, abstract_excerpt: 'x' }],
        offlineCached: false,
        generation: WORK_STATUSES.indexOf(status) + 2,
      })
      await nextTick()
      expect(el.querySelector('[data-prks-work-selection-host]')).toBe(selection)
      expect(el.querySelector('.prks-page-title')?.textContent).toBe(`${status}`)
      expect(el.querySelector('.prks-scope-line')?.textContent).toBe('1 file')
      expect(el.querySelectorAll('[data-work-id]').length).toBe(1)
      expect(el.querySelector('[data-work-id]')?.getAttribute('data-work-id')).toBe(status)
    }

    presentProgress({ owner: pane, host: el, status: 'Not Started', rows: [], offlineCached: false, generation: 20 })
    await nextTick()
    expect(el.querySelector('.prks-state.prks-state--empty .prks-state__heading')?.textContent).toBe(
      'No files with this progress status yet.',
    )
    expect(el.querySelector('.progress-empty-msg')).toBeNull()
    expect(el.querySelector('[data-work-id]')).toBeNull()
    expect(el.querySelector('.prks-scope-line')?.textContent).toBe('0 files')
  })

  it('suppresses cached thumbnails and drops stale rows when the status changes', async () => {
    installBrowseChrome()
    const el = host()
    const pane = owner()
    presentProgress({
      owner: pane,
      host: el,
      status: 'Planned',
      rows: [
        { id: 'stay', title: 'Stay', status: 'Planned', abstract_excerpt: 'p', file_path: '/api/assets/AS-stay-pdf/content' },
        { id: 'move', title: 'Move', status: 'Planned', abstract_excerpt: 'p', file_path: '/api/assets/AS-move-pdf/content' },
      ],
      offlineCached: true,
      generation: 1,
    })
    expect(el.querySelectorAll('.work-card__thumb--empty').length).toBe(2)

    presentProgress({
      owner: pane,
      host: el,
      status: 'Completed',
      rows: [
        { id: 'stay', title: 'Stay', status: 'Planned', abstract_excerpt: 'p' },
        { id: 'move', title: 'Move', status: 'Completed', abstract_excerpt: 'c', file_path: '/api/assets/AS-move-pdf/content' },
      ],
      offlineCached: true,
      generation: 2,
    })
    await nextTick()
    expect(Array.from(el.querySelectorAll('[data-work-id]')).map((node) => node.getAttribute('data-work-id'))).toEqual([
      'move',
    ])
    expect(el.querySelector('.prks-page-title')?.textContent).toBe('Completed')
    expect(el.querySelector('[data-work-id="move"] .work-card__context')?.textContent).toBe('c…')
    expect(el.querySelector('[data-work-id="move"] .work-card__thumb--empty')).not.toBeNull()
  })

  it('canonicalizes an invalid status and ignores an older generation', async () => {
    installBrowseChrome()
    const el = host()
    const pane = owner()
    const hash = window.location.hash
    presentProgress({
      owner: pane,
      host: el,
      status: 'Finished',
      rows: [{ id: 'n', title: 'None', status: 'Not Started' }],
      offlineCached: false,
      generation: 3,
    })
    expect(el.querySelector('.prks-page-title')?.textContent).toBe('Not Started')
    expect(window.location.hash).toBe(hash)

    presentProgress({
      owner: pane,
      host: el,
      status: 'Paused',
      rows: [{ id: 'late', title: 'Late', status: 'Paused' }],
      offlineCached: false,
      generation: 2,
    })
    await nextTick()
    expect(el.querySelector('.prks-page-title')?.textContent).toBe('Not Started')
    expect(el.querySelector('[data-work-id="late"]')).toBeNull()
    expect(el.querySelector('[data-work-id="n"]')).not.toBeNull()
  })
})
