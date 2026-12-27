import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dismissRouteSurface, readRouteSurface } from '../../route-surface/lifecycle'
import { resetPrksQueryClientForTests } from '../../query/client'
import { presentSearch, registerSearchBridge, resetSearchSessionForTests } from './session'

afterEach(() => {
  resetSearchSessionForTests()
  resetPrksQueryClientForTests()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  delete window.prksVuePresentRoute
  delete window.prksVueDismissRoute
  delete window.prksAbstractExcerpt
  delete window.prksReleaseWorkThumbPreview
  delete window.prksReleaseLazyWorkThumbs
  delete window.prksInitLazyWorkThumbs
  delete window.prksNavigate
  delete window.prksOpenSavedViewModalFromCurrentSearch
})

function host(): HTMLElement {
  const el = document.createElement('div')
  document.body.appendChild(el)
  return el
}

function owner(tabId: string) {
  const state = { generation: 0, route: { name: 'search' } as { name: string } }
  return {
    tabId,
    state,
    isCurrent: (generation: number) => generation === state.generation,
    get lastResolvedRoute() {
      return state.route
    },
  }
}

function cards(): void {}

describe('Search route bridge', () => {
  it('paints already-effective rows per owner without fetching or publishing shell state', () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    cards()
    window.prksAbstractExcerpt = (value) => String(value).slice(0, 3)
    const main = owner('main')
    const other = owner('other')
    main.state.generation = 5
    other.state.generation = 1
    const mainHost = host()
    const otherHost = host()
    presentSearch({
      owner: main,
      host: mainHost,
      request: { q: 'adorno', author: '', publisher: '', tag: '', any: '' },
      canonicalHash: '#/search?q=adorno',
      rows: [{ id: 'w1', abstract: 'abcdef', status: 'Completed' }],
      generation: 5,
      shell: true,
    })
    presentSearch({
      owner: other,
      host: otherHost,
      request: { tag: 'T' },
      canonicalHash: '#/search?tag=T',
      rows: [],
      generation: 1,
      shell: false,
    })
    expect(mainHost.querySelector('.prks-page-title')?.textContent).toBe('Search results for “adorno”')
    expect(mainHost.querySelector('[data-work-id="w1"] .work-card__context')?.textContent).toBe('abc…')
    expect(mainHost.querySelector('.prks-scope-line')?.textContent).toBe('1 result')
    expect((mainHost.querySelector('#search-q-input') as HTMLInputElement).value).toBe('adorno')
    expect(mainHost.querySelector('#prks-save-view-btn')).not.toBeNull()
    expect(otherHost.querySelector('.prks-page-title')?.textContent).toBe('Tagged “T”')
    expect(otherHost.querySelector('.search-advanced')).toBeNull()
    expect(otherHost.querySelector('.prks-inline-message')?.textContent).toBe('No files or folders have this tag yet.')
    expect(otherHost.querySelector('[data-work-id="w1"]')).toBeNull()
    expect(readRouteSurface(main)).toMatchObject({ name: 'search', canonicalHash: '#/search?q=adorno', ownsMainShell: true })
    expect(readRouteSurface(other)?.ownsMainShell).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('lists the tagged Folders above the tagged files', () => {
    const pane = owner('main')
    pane.state.generation = 1
    const el = host()
    presentSearch({
      owner: pane, host: el, request: { tag: 'T' }, canonicalHash: '#/search?tag=T', rows: [],
      folders: [{ id: 'F-1', title: 'Shelf → Drafts', work_count: 2 }], generation: 1,
    })
    expect(el.querySelector('.prks-scope-line')?.textContent).toBe('1 result')
    expect([...el.querySelectorAll('h2')].map((heading) => heading.textContent)).toEqual(['Folders', 'Files'])
    const link = el.querySelector('[data-folder-id="F-1"] a')
    expect(link?.getAttribute('href')).toBe('#/folders/F-1')
    expect(link?.textContent).toContain('Shelf → Drafts')
    expect(el.querySelector('.prks-inline-message')?.textContent).toBe('No files have this tag.')
  })

  it('shows a failed search as a failure that can run again, not as zero matches', async () => {
    const navigate = vi.fn().mockResolvedValue(true)
    window.prksNavigate = navigate
    const pane = owner('main')
    pane.state.generation = 1
    const el = host()
    const present = (generation: number, error: unknown) => {
      pane.state.generation = generation
      presentSearch({
        owner: pane, host: el, request: { q: 'x' }, canonicalHash: '#/search?q=x', rows: [], error, generation,
      })
    }
    present(1, { status: 503, message: 'Request failed (503)', refused: false })
    const failure = el.querySelector('[data-prks-search-failed]')
    expect(failure?.textContent).toContain('The search did not complete.')
    expect(failure?.textContent).not.toContain('503')
    expect(el.textContent).not.toContain('No results found')
    expect(el.querySelector('[data-search-broaden]')).toBeNull()
    expect((el.querySelector('.prks-scope-line') as HTMLElement).style.display).toBe('none')
    failure?.querySelector('button')?.click()
    await nextTick()
    expect(navigate).toHaveBeenCalledWith('#/search?q=x', { tabId: 'main', replace: true })

    present(2, { status: 400, message: 'This search is too long.', refused: true })
    await nextTick()
    expect(el.querySelector('[data-prks-search-failed]')?.textContent).toContain('This search is too long.')
    expect(el.querySelector('[data-prks-search-failed] button')).toBeNull()

    present(3, null)
    await nextTick()
    expect(el.querySelector('[data-prks-search-failed]')).toBeNull()
    expect(el.querySelector('[data-search-empty]')?.textContent).toContain('No match for “x”')
  })

  it('renders the all-fields form and submits through the owning tab', async () => {
    cards()
    const navigate = vi.fn()
    window.prksNavigate = navigate
    const pane = owner('main')
    pane.state.generation = 2
    const el = host()
    presentSearch({ owner: pane, host: el, request: { q: 'x', any: 'yes' }, rows: [], generation: 2 })
    expect(el.querySelector('#search-q-input')).toBeNull()
    const input = el.querySelector('#search-any-input') as HTMLInputElement
    expect(input.value).toBe('x')
    input.value = 'critical'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    expect(navigate).toHaveBeenCalledWith('#/search?any=1&q=critical', { tabId: 'main' })
  })

  it('keeps mode and filters local until submit and saves the displayed results', async () => {
    const pane = owner('main')
    pane.state.generation = 1
    const el = host()
    const navigate = vi.fn()
    const save = vi.fn()
    window.prksNavigate = navigate
    window.prksOpenSavedViewModalFromCurrentSearch = save
    presentSearch({
      owner: pane,
      host: el,
      request: { q: 'cities', author: 'Jacobs' },
      canonicalHash: '#/search?q=cities&author=Jacobs',
      rows: [],
      generation: 1,
    })
    const [all, advanced] = el.querySelectorAll<HTMLButtonElement>('.search-advanced__mode button')
    const field = (id: string) => el.querySelector<HTMLInputElement>('#search-' + id + '-input')
    const submit = el.querySelector<HTMLButtonElement>('#search-run-btn')!
    const publisher = field('publisher')!
    publisher.value = 'Vintage'
    publisher.dispatchEvent(new Event('input'))
    all!.click()
    await nextTick()
    expect(all!.getAttribute('aria-pressed')).toBe('true')
    expect(field('author')).toBeNull()
    expect(field('publisher')).toBeNull()
    expect(field('any')?.value).toBe('cities')
    expect(navigate).not.toHaveBeenCalled()
    el.querySelector<HTMLButtonElement>('#prks-save-view-btn')!.click()
    expect(save).toHaveBeenCalledWith('#/search?q=cities&author=Jacobs')
    submit.click()
    expect(navigate).toHaveBeenLastCalledWith('#/search?any=1&q=cities', { tabId: 'main' })

    advanced!.click()
    await nextTick()
    expect(advanced!.getAttribute('aria-pressed')).toBe('true')
    expect(field('author')?.value).toBe('Jacobs')
    expect(field('publisher')?.value).toBe('Vintage')
    submit.click()
    expect(navigate).toHaveBeenLastCalledWith('#/search?q=cities&author=Jacobs&publisher=Vintage', { tabId: 'main' })
  })

  it('keeps an empty search ready for input and ignores blank, repeated and composing submits', async () => {
    const pane = owner('main')
    pane.state.generation = 1
    const el = host()
    const navigate = vi.fn()
    window.prksNavigate = navigate
    presentSearch({ owner: pane, host: el, request: {}, rows: [], generation: 1 })
    expect(el.querySelector('h1')?.textContent).toBe('Search')
    expect(el.querySelector('.prks-inline-message')).toBeNull()
    const input = el.querySelector<HTMLInputElement>('#search-q-input')!
    const submit = el.querySelector<HTMLButtonElement>('#search-run-btn')!
    expect(submit.disabled).toBe(true)
    const type = (value: string) => {
      input.value = value
      input.dispatchEvent(new Event('input'))
    }
    const enter = (options: KeyboardEventInit) =>
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ...options }))
    type('  ')
    enter({})
    type('marsh')
    await nextTick()
    expect(submit.disabled).toBe(false)
    enter({ isComposing: true })
    enter({ repeat: true })
    expect(navigate).not.toHaveBeenCalled()
    enter({})
    expect(navigate).toHaveBeenCalledWith('#/search?q=marsh', { tabId: 'main' })
  })

  it('offers just one way to clear a single query and restores focus after resetting edits', async () => {
    const pane = owner('other')
    pane.state.generation = 2
    const el = host()
    const navigate = vi.fn()
    window.prksNavigate = navigate
    presentSearch({ owner: pane, host: el, request: { any: 1, q: 'marsh' }, rows: [], generation: 2 })
    expect(el.querySelector('[data-search-clear]')).toBeNull()
    expect(el.querySelector('[data-search-broaden]')).toBeNull()
    const input = el.querySelector<HTMLInputElement>('#search-any-input')!
    input.value = 'birds'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(el.querySelector('[data-search-remove]')).toBeNull()
    el.querySelector<HTMLButtonElement>('[data-search-reset]')!.click()
    await nextTick()
    await nextTick()
    expect(input.value).toBe('marsh')
    expect(document.activeElement).toBe(input)
    expect(navigate).not.toHaveBeenCalled()
    el.querySelector<HTMLButtonElement>('[data-search-remove="q"]')!.click()
    expect(navigate).toHaveBeenCalledWith('#/search', { tabId: 'other' })
  })

  it('retries empty advanced results across all fields only for an unchanged, current search', async () => {
    const pane = owner('other')
    pane.state.generation = 1
    const el = host()
    const navigate = vi.fn()
    window.prksNavigate = navigate
    const request = { q: 'salt marsh', author: 'Kovac', publisher: 'Coastal' }
    presentSearch({ owner: pane, host: el, request, rows: [], generation: 1 })
    const retry = () => el.querySelector<HTMLButtonElement>('[data-search-broaden]')
    expect(el.querySelector('[data-search-empty] h2')?.textContent).toBe('No match for “salt marsh”')
    expect(retry()?.disabled).toBe(false)
    retry()!.click()
    expect(navigate).toHaveBeenCalledWith('#/search?any=1&q=salt+marsh', { tabId: 'other' })
    const input = el.querySelector<HTMLInputElement>('#search-author-input')!
    input.value = 'New author'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(retry()?.disabled).toBe(true)
    el.querySelector<HTMLButtonElement>('[data-search-reset]')!.click()
    await nextTick()
    pane.state.generation = 2
    retry()!.click()
    expect(navigate).toHaveBeenCalledTimes(1)
  })

  it('shows applied criteria as chips that remove one filter, clear all or reset a draft', async () => {
    const pane = owner('main')
    pane.state.generation = 1
    const el = host()
    const navigate = vi.fn()
    window.prksNavigate = navigate
    presentSearch({
      owner: pane,
      host: el,
      request: { q: 'cities', author: 'Jacobs', publisher: 'Vintage' },
      rows: [],
      generation: 1,
    })
    const chip = (field: string) => el.querySelector<HTMLButtonElement>(`[data-search-remove="${field}"]`)
    expect([...el.querySelectorAll('[data-search-remove]')].map((b) => b.getAttribute('data-search-remove')))
      .toEqual(['q', 'author', 'publisher'])
    expect(chip('publisher')!.getAttribute('aria-label')).toBe('Remove Publisher filter for Vintage')
    expect(el.querySelector('.prks-page-title')?.classList.contains('prks-sr-only')).toBe(true)
    chip('publisher')!.click()
    expect(navigate).toHaveBeenLastCalledWith('#/search?q=cities&author=Jacobs', { tabId: 'main' })

    const author = el.querySelector<HTMLInputElement>('#search-author-input')!
    author.value = 'Lynch'
    author.dispatchEvent(new Event('input'))
    await nextTick()
    expect(chip('q')!.disabled).toBe(true)
    expect(el.querySelector('[data-search-clear]')).toBeNull()
    const reset = el.querySelector<HTMLButtonElement>('[data-search-reset]')!
    expect(reset.textContent).toContain('Reset draft')
    expect(reset.classList.contains('prks-btn--compact')).toBe(false)
    reset.click()
    await nextTick()
    expect(author.value).toBe('Jacobs')
    expect(chip('q')!.disabled).toBe(false)

    navigate.mockClear()
    const clear = el.querySelector<HTMLButtonElement>('[data-search-clear]')!
    expect(clear.textContent).toContain('Clear all')
    expect(clear.classList.contains('prks-btn--compact')).toBe(false)
    clear.click()
    expect(navigate).toHaveBeenCalledWith('#/search', { tabId: 'main' })
  })

  it('keeps a named clear action on a query heading but not on a tag', async () => {
    const navigate = vi.fn()
    window.prksNavigate = navigate
    const pane = owner('main')
    pane.state.generation = 1
    const el = host()
    presentSearch({ owner: pane, host: el, request: { q: 'parks', any: 'yes' }, rows: [], generation: 1 })
    const chip = el.querySelector<HTMLButtonElement>('[data-search-remove="q"]')!
    expect(chip.getAttribute('aria-label')).toBe('Remove Search all fields filter for parks')
    expect(el.querySelector('.prks-page-title')?.classList.contains('prks-sr-only')).toBe(false)
    chip.click()
    expect(navigate).toHaveBeenCalledWith('#/search', { tabId: 'main' })

    const tagged = owner('other')
    tagged.state.generation = 1
    const other = host()
    presentSearch({ owner: tagged, host: other, request: { tag: 'T' }, rows: [], generation: 1 })
    expect(other.querySelector('.search-criteria')).toBeNull()
  })

  it('removes one criterion from a mixed all-fields search and keeps the others', () => {
    const navigate = vi.fn()
    window.prksNavigate = navigate
    const pane = owner('main')
    pane.state.generation = 1
    const el = host()
    presentSearch({
      owner: pane,
      host: el,
      request: { q: 'cities', any: '1', author: 'Jane', publisher: 'Press' },
      rows: [],
      generation: 1,
    })
    const chip = (field: string) => el.querySelector<HTMLButtonElement>(`[data-search-remove="${field}"]`)!
    chip('author').click()
    expect(navigate).toHaveBeenLastCalledWith('#/search?any=1&q=cities&publisher=Press', { tabId: 'main' })
    chip('q').click()
    expect(navigate).toHaveBeenLastCalledWith('#/search?author=Jane&publisher=Press', { tabId: 'main' })
  })

  it('keeps unsent edits when results refresh and resets them for a different search', async () => {
    const pane = owner('main')
    const el = host()
    const navigate = vi.fn()
    window.prksNavigate = navigate
    const paint = (generation: number, author: string) => {
      pane.state.generation = generation
      presentSearch({
        owner: pane,
        host: el,
        request: { q: 'cities', author },
        rows: generation === 1 ? [] : [{ id: 'new' }],
        generation,
      })
    }
    const field = (id: string) => el.querySelector<HTMLInputElement>('#search-' + id + '-input')!
    paint(1, 'Jacobs')
    for (const [id, value] of Object.entries({ q: 'parks', author: 'Olmsted', publisher: 'Vintage' })) {
      const input = field(id)
      input.value = value
      input.dispatchEvent(new Event('input'))
    }
    const [all, advanced] = el.querySelectorAll<HTMLButtonElement>('.search-advanced__mode button')
    all!.click()
    await nextTick()
    paint(2, 'Jacobs')
    await nextTick()
    expect(all!.getAttribute('aria-pressed')).toBe('true')
    expect(field('any').value).toBe('parks')
    advanced!.click()
    await nextTick()
    el.querySelector<HTMLButtonElement>('#search-run-btn')!.click()
    expect(navigate).toHaveBeenCalledWith('#/search?q=parks&author=Olmsted&publisher=Vintage', { tabId: 'main' })

    paint(3, 'Lynch')
    await nextTick()
    expect(field('q').value).toBe('cities')
    expect(field('author').value).toBe('Lynch')
    expect(field('publisher').value).toBe('')
  })

  it('blocks pending actions until a current paint and unmounts on leave during refresh', async () => {
    const cleanups: Array<() => void> = []
    const pane = {
      ...owner('main'),
      registerCleanup(fn: () => void) {
        cleanups.push(fn)
      },
      __prksRetainSearchSurface: false,
    }
    const navigate = vi.fn()
    const save = vi.fn()
    window.prksNavigate = navigate
    window.prksOpenSavedViewModalFromCurrentSearch = save
    const el = host()
    const paint = (generation: number) => presentSearch({
      owner: pane, host: el, request: { q: 'cities' }, canonicalHash: '#/search?q=cities', rows: [], generation,
    })
    pane.state.generation = 2
    paint(2)
    pane.__prksRetainSearchSurface = true
    cleanups.shift()!()
    paint(1)
    await nextTick()
    const query = el.querySelector<HTMLInputElement>('#search-q-input')!
    const button = el.querySelector<HTMLButtonElement>('#search-run-btn')!
    const bookmark = el.querySelector<HTMLButtonElement>('#prks-save-view-btn')!
    expect(button.disabled).toBe(true)
    expect(bookmark.disabled).toBe(true)
    query.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    bookmark.click()
    expect(navigate).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()

    pane.state.generation = 3
    paint(3)
    await nextTick()
    expect(button.disabled).toBe(false)
    query.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    bookmark.click()
    expect(navigate).toHaveBeenCalledWith('#/search?q=cities', { tabId: 'main' })
    expect(save).toHaveBeenCalledWith('#/search?q=cities')

    cleanups.shift()!()
    pane.__prksRetainSearchSurface = false
    cleanups.shift()!()
    expect(el.querySelector('#search-q-input')).toBeNull()
    expect(cleanups).toHaveLength(0)
  })

  it('repaints the shown title and empty state after a language change', async () => {
    const pane = owner('main')
    pane.state.generation = 1
    const el = host()
    presentSearch({ owner: pane, host: el, request: { q: 'kant' }, rows: [], generation: 1 })
    await nextTick()
    const shown = () => [el.querySelector('.prks-page-title')?.textContent, el.querySelector('[data-search-empty]')?.textContent?.trim()]
    const english = shown()
    expect(english[0]).toContain('kant')
    window.prksI18n!.setPreference('en-XA')
    await nextTick()
    expect(shown().every((text) => text?.includes('⟦'))).toBe(true)
    window.prksI18n!.setPreference('en')
    await nextTick()
    expect(shown()).toEqual(english)
  })

  it('ignores a stale generation and a stale submit', async () => {
    cards()
    const navigate = vi.fn()
    window.prksNavigate = navigate
    const pane = owner('main')
    pane.state.generation = 3
    const el = host()
    presentSearch({ owner: pane, host: el, request: { q: 'a' }, rows: [{ id: 'a' }], generation: 3 })
    presentSearch({ owner: pane, host: el, request: { q: 'b' }, rows: [{ id: 'b' }], generation: 2 })
    await nextTick()
    expect(el.querySelector('[data-work-id="a"]')).not.toBeNull()
    expect(el.querySelector('[data-work-id="b"]')).toBeNull()
    pane.state.generation = 4
    ;(el.querySelector('#search-run-btn') as HTMLButtonElement).click()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('releases scoped thumb resources before a rewrite and on dismiss', async () => {
    const released: string[] = []
    window.prksReleaseLazyWorkThumbs = (root) => {
      released.push(
        (root as HTMLElement).querySelector('[data-work-id]')?.getAttribute('data-work-id') || 'empty',
      )
    }
    cards()
    const pane = owner('main')
    pane.state.generation = 1
    const el = host()
    presentSearch({ owner: pane, host: el, request: { q: 'a' }, rows: [{ id: 'a' }], generation: 1 })
    presentSearch({ owner: pane, host: el, request: { q: 'a' }, rows: [{ id: 'b' }], generation: 2 })
    await nextTick()
    // First mount has nothing to release. The rewrite must still see card `a`.
    expect(released).toEqual(['a'])
    dismissRouteSurface(pane)
    expect(released).toEqual(['a', 'b'])
    expect(el.querySelector('[data-prks-search-view]')).toBeNull()
  })

  it('registers the bridge and paints the host that stored the early request', () => {
    cards()
    const el = host()
    const decoy = host()
    el.setAttribute('data-prks-vue-route-host', 'true')
    decoy.setAttribute('data-prks-vue-route-host', 'true')
    ;(el as HTMLElement & { __prksVueRouteRequest?: object }).__prksVueRouteRequest = {
      feature: 'search',
      owner: owner('main'),
      host: decoy,
      request: { q: 'early' },
      canonicalHash: '#/search?q=early',
      rows: [{ id: 'early' }],
      generation: 1,
    }
    registerSearchBridge(window)
    expect(window.prksVuePresentRoute).toBeTypeOf('function')
    expect(el.querySelector('[data-work-id="early"]')).not.toBeNull()
    expect(decoy.querySelector('[data-work-id="early"]')).toBeNull()
  })

  it('names the Saved View it refines and offers Update only for other criteria', async () => {
    let view: object | null = {
      id: 'SV1', name: 'Theory', search: { mode: 'advanced', q: 'a', tag: '', author: '', publisher: '' },
      revision: 3, created_at: '', updated_at: '',
    }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(view ?? { error: 'gone' }), { status: view ? 200 : 404 })))
    const pane = owner('main')
    const el = host()
    const present = async (request: object) => {
      pane.state.generation += 1
      dismissRouteSurface(pane)
      presentSearch({ owner: pane, host: el, request, rows: [], generation: pane.state.generation })
      await vi.waitFor(() => expect(el.querySelector('[data-search-source-view]')?.textContent).not.toContain('Loading'))
    }
    await present({ q: 'a', view: 'SV1' })
    const link = el.querySelector('[data-search-source-view] a')
    expect(link?.textContent).toBe('Theory')
    expect(link?.getAttribute('href')).toBe('#/views/SV1')
    expect(el.querySelector('[data-search-update-view]')).toBeNull()
    expect(el.querySelector('#prks-save-view-btn')?.textContent?.trim()).toBe('Save as new view')

    await present({ q: 'b', view: 'SV1', rev: '0' })
    const update = el.querySelector<HTMLButtonElement>('[data-search-update-view]')
    expect(update?.textContent).toContain('Update view')
    let refuse: (() => void) | undefined
    let sent: unknown
    vi.mocked(fetch).mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      sent = JSON.parse(String(init?.body))
      refuse = () => reject(new Error('lost'))
    }))
    update?.click()
    await nextTick()
    const form = el.querySelector('.search-advanced')
    expect(form?.hasAttribute('inert')).toBe(true)
    await vi.waitFor(() => expect(refuse).toBeDefined())
    // The revision that was opened, not the later one that this page read.
    expect(sent).toMatchObject({ base_revision: 0 })
    refuse?.()
    await vi.waitFor(() => expect(el.querySelector('[data-search-update-error]')?.textContent).toContain('Could not update Saved View.'))
    await nextTick()
    expect(form?.hasAttribute('inert')).toBe(false)

    view = null
    update?.click()
    await vi.waitFor(() => expect(el.querySelector('[data-search-source-view]')?.textContent).toContain('was deleted'))
    expect(el.querySelector('[data-search-update-view]')).toBeNull()
    expect(el.querySelector('#search-q-input')).not.toBeNull()

    await present({ q: 'b', view: 'SV1' })
    expect(el.querySelector('[data-search-source-view]')?.textContent).toBe('The Saved View of this search was deleted.')
    expect(el.querySelector('[data-search-update-view]')).toBeNull()
    expect(el.querySelector('#prks-save-view-btn')?.textContent?.trim()).toBe('Save View')
  })
})
