import '../../../../frontend/js/research-links.js'
import { nextTick } from 'vue'
import { formatters } from '../../i18n'
import { bundledCatalogs } from '../../i18n/catalog'
import { createI18nRuntime } from '../../i18n/runtime'
import { installLocaleReactivity } from '../../i18n/vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dismissRouteSurface, readRouteSurface } from '../../route-surface/lifecycle'
import {
  PLAYLISTS_RETAIN_SURFACE_KEY,
  presentPlaylistDetail,
  presentPlaylistsIndex,
  registerPlaylistsBridge,
  resetPlaylistsSessionForTests,
} from './session'

beforeEach(() => {
  /* Edit pins each shown field at revision 1. */
  window.prksPinPlaylistEdit = vi.fn(async (_id: string, shown: Record<string, string>) =>
    Object.fromEntries(Object.entries(shown).map(([field, value]) => [field, { value, revision: 1 }])))
})

afterEach(() => {
  resetPlaylistsSessionForTests()
  delete window.prksPinPlaylistEdit
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  delete window.prksVuePresentRoute
  delete window.prksVueDismissRoute
  delete window.prksOpenNewPlaylistModalFromPlaylistsPage
  delete window.updatePlaylist
  delete window.prksReloadPlaylistDetail
  delete window.renderPlaylistDetail
  delete window.updatePanelContent
  delete window.prksTabContextOwnsEntityRoute
  delete window.prksOfflineRuntimeState
  delete window.prksOfflineRuntimeSubscribe
  delete window.deletePlaylistFromDetail
  delete window.reorderPlaylist
  delete window.addWorkToPlaylist
  delete window.removeWorkFromPlaylist
  delete window.fetchWorks
  delete window.prksHydratePendingWorkMetadata
  delete window.prksEffectiveBrowseRows
  delete window.prksConsumeApiError
  delete window.prksInferWorkSourceKind
  delete window.prksSaveWorkFieldDurably
  delete window.prksAlertMessage
  delete window.prksIcon
})

function host(): HTMLElement {
  const el = document.createElement('div')
  document.body.appendChild(el)
  return el
}

async function flushView(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function owner(tabId = 'tab') {
  return {
    tabId,
    isCurrent: () => true,
    lastResolvedRoute: { name: 'playlist-detail' as const, params: { playlistId: 'PL-1' } },
    ui: { playlistEditing: false, playlistRename: {} as Record<string, boolean> },
    getEntity: () => ({ id: 'PL-1' }),
  }
}

const playlist = {
  id: 'PL-1',
  title: 'Course',
  description: 'A description',
  original_url: 'https://example.test/course',
  items: [
    { id: 'W1', title: 'First', author_text: 'Channel', published_date: '2021-03-04' },
    { id: 'W2', title: 'Second', author_text: 'Other', published_date: '' },
  ],
}

describe('Playlists route surface', () => {
  it('moves straight to a chosen position without swapping the intervening titles', async () => {
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    const items = [...playlist.items, { ...playlist.items[0], id: 'W3', title: 'Third' }]
    window.reorderPlaylist = vi.fn(async () => null)
    presentPlaylistDetail({ owner: pane, host: el, playlist: { ...playlist, items }, editing: true, generation: 1 })
    await flushView()
    el.querySelector<HTMLButtonElement>('[data-pl-move="W1"]')!.click()
    await nextTick()
    expect(el.querySelector<HTMLButtonElement>('[data-pl-destination="1"]')!.disabled).toBe(true)
    expect(el.querySelector('[data-pl-position]')).toBeNull()
    const destination = el.querySelector<HTMLButtonElement>('[data-pl-destination="3"]')!
    destination.focus()
    destination.click()
    await flushView()
    expect(window.reorderPlaylist).toHaveBeenCalledExactlyOnceWith('PL-1', ['W2', 'W3', 'W1'])
    expect(el.querySelector('[data-pl-destination]')).toBeNull()
    expect(document.activeElement).toBe(el.querySelector('[data-pl-move="W1"]'))
  })

  it('keeps focus on the moved video after the disabled arrow drops it', async () => {
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    const items = [...playlist.items, { ...playlist.items[0], id: 'W3', title: 'Third' }]
    // A busy button is disabled, and a browser then moves focus to the page.
    window.reorderPlaylist = vi.fn(async () => { (document.activeElement as HTMLElement | null)?.blur(); return null })
    presentPlaylistDetail({ owner: pane, host: el, playlist: { ...playlist, items }, editing: true, generation: 1 })
    await flushView()
    el.querySelector<HTMLButtonElement>('[data-pl-up="W3"]')!.focus()
    el.querySelector<HTMLButtonElement>('[data-pl-up="W3"]')!.click()
    await flushView()
    expect(window.reorderPlaylist).toHaveBeenLastCalledWith('PL-1', ['W1', 'W3', 'W2'])
    presentPlaylistDetail({ owner: pane, host: el, playlist: { ...playlist, items: [items[0]!, items[2]!, items[1]!] }, editing: true, generation: 1 })
    await flushView()
    expect(document.activeElement).toBe(el.querySelector('[data-pl-up="W3"]'))
    el.querySelector<HTMLButtonElement>('[data-pl-up="W3"]')!.click()
    await flushView()
    expect(window.reorderPlaylist).toHaveBeenLastCalledWith('PL-1', ['W3', 'W1', 'W2'])
    presentPlaylistDetail({ owner: pane, host: el, playlist: { ...playlist, items: [items[2]!, items[0]!, items[1]!] }, editing: true, generation: 1 })
    await flushView()
    expect(document.activeElement).toBe(el.querySelector('[data-pl-down="W3"]'))
  })

  it('steps or types a destination in a long playlist and commits only on submit', async () => {
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    const items = Array.from({ length: 11 }, (_, i) => ({ ...playlist.items[0], id: 'W' + (i + 1) }))
    window.reorderPlaylist = vi.fn(async () => null)
    presentPlaylistDetail({ owner: pane, host: el, playlist: { ...playlist, items }, editing: true, generation: 1 })
    await flushView()
    el.querySelector<HTMLButtonElement>('[data-pl-move="W1"]')!.click()
    await nextTick()
    const field = el.querySelector<HTMLInputElement>('[data-pl-position]')!
    expect(el.querySelector('[data-pl-destination]')).toBeNull()
    const plus = field.nextElementSibling as HTMLButtonElement
    plus.click()
    await nextTick()
    expect(field.value).toBe('2')
    field.value = '11'
    field.dispatchEvent(new Event('input'))
    await nextTick()
    expect(plus.disabled).toBe(true)
    expect(window.reorderPlaylist).not.toHaveBeenCalled()
    field.form!.dispatchEvent(new Event('submit', { cancelable: true }))
    await flushView()
    expect(window.reorderPlaylist).toHaveBeenCalledExactlyOnceWith('PL-1', [...items.slice(1).map(item => item.id), 'W1'])
  })

  it('closes the position picker when its video leaves and stays closed when it returns', async () => {
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    const items = Array.from({ length: 4 }, (_, i) => ({ ...playlist.items[0], id: 'W' + (i + 1) }))
    window.reorderPlaylist = vi.fn(async () => null)
    const show = (rows: typeof items) =>
      presentPlaylistDetail({ owner: pane, host: el, playlist: { ...playlist, items: rows }, editing: true, generation: 1 })
    show(items)
    await flushView()
    el.querySelector<HTMLButtonElement>('[data-pl-move="W1"]')!.click()
    await nextTick()
    expect(el.querySelector('[data-pl-destination]')).not.toBeNull()
    show(items.slice(1))
    await flushView()
    show([...items.slice(1), items[0]!])
    await flushView()
    expect(el.querySelector('[data-pl-destination]')).toBeNull()
    el.querySelector<HTMLButtonElement>('[data-pl-move="W1"]')!.click()
    await nextTick()
    expect(el.querySelector<HTMLButtonElement>('[data-pl-destination="4"]')!.disabled).toBe(true)
    expect(window.reorderPlaylist).not.toHaveBeenCalled()
  })

  it('matches equivalent Unicode titles without changing their display text', async () => {
    const el = host()
    const navigate = vi.fn()
    vi.stubGlobal('prksNavigate', navigate)
    const title = 'Éditions musicales · Straße · ΟΔΟΣ'
    presentPlaylistsIndex({
      owner: owner(),
      host: el,
      items: [{ id: 'PL-1', title, description: '', item_count: 1 }],
      generation: 1,
    })
    const search = el.querySelector<HTMLInputElement>('#prks-playlists-search')!
    for (const term of ['\u00a0 ', 'E\u0301ditions', 'STRASSE', 'σ']) {
      search.value = term
      search.dispatchEvent(new Event('input'))
      await nextTick()
      expect(el.querySelector('.playlists-page__name')?.textContent, term).toBe(title)
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
      expect(navigate).toHaveBeenCalledTimes(term.trim() ? 1 : 0)
      navigate.mockClear()
    }
  })

  it('ranks titles above descriptions and exposes the matching passage', async () => {
    const el = host()
    const navigate = vi.fn()
    vi.stubGlobal('prksNavigate', navigate)
    presentPlaylistsIndex({
      owner: owner('side'), host: el, generation: 1,
      items: [
        { id: 'PL-1', title: 'Methods', description: 'Notes '.repeat(50) + 'Tides at the pier' },
        { id: 'PL-2', title: 'Rising tides' },
        { id: 'PL-3', title: 'Tides' },
        { id: 'PL-4', title: 'Tides at dawn' },
      ],
    })
    const search = el.querySelector<HTMLInputElement>('#prks-playlists-search')!
    const titles = () => [...el.querySelectorAll('.playlists-page__name')].map(row => row.textContent)
    expect(titles()).toEqual(['Methods', 'Rising tides', 'Tides', 'Tides at dawn'])
    for (const term of ['TIDES', 'pier']) {
      search.value = term
      search.dispatchEvent(new Event('input'))
      await nextTick()
      if (term === 'TIDES') expect(titles()).toEqual(['Tides', 'Tides at dawn', 'Rising tides', 'Methods'])
      expect(el.querySelector('.playlist-summary .meta-row')?.textContent).toContain('Tides at the pier')
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    }
    expect(navigate).toHaveBeenCalledOnce()
    expect(navigate).toHaveBeenCalledWith('#/playlists/PL-1', { tabId: 'side' })
  })

  it('opens the single matching playlist in the originating pane and ignores stale Edit clicks', async () => {
    const pane = owner('side')
    const el = host()
    const navigate = vi.fn()
    const toggle = vi.fn()
    vi.stubGlobal('prksNavigate', navigate)
    vi.stubGlobal('prksTogglePlaylistEdit', toggle)
    presentPlaylistsIndex({
      owner: pane,
      host: el,
      items: [
        { id: 'PL/1', title: 'Course outline', description: '', item_count: 2 },
        { id: 'PL-2', title: 'Course resources', description: '', item_count: 1 },
      ],
      generation: 1,
    })
    const search = el.querySelector<HTMLInputElement>('#prks-playlists-search')!
    for (const term of ['course', 'outline']) {
      search.value = term
      search.dispatchEvent(new Event('input'))
      await nextTick()
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    }
    expect(navigate).toHaveBeenCalledOnce()
    expect(navigate).toHaveBeenCalledWith('#/playlists/PL%2F1', { tabId: 'side' })

    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: false, generation: 2 })
    await nextTick()
    const edit = el.querySelector<HTMLButtonElement>('#prks-playlist-toggle-edit')!
    window.prksTabContextOwnsEntityRoute = () => false
    edit.click()
    expect(toggle).not.toHaveBeenCalled()
    window.prksTabContextOwnsEntityRoute = () => true
    edit.click()
    expect(toggle).toHaveBeenCalledWith(pane)
  })

  it.each([
    ['https://example.test/list', 'https://example.test/list'],
    ['javascript:alert(1)', null],
    ['data:text/html,hello', null],
  ])('shows the original address %s on the page, as a link only when it is a web address', (url, href) => {
    const pane = owner('main')
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist: { ...playlist, original_url: url }, editing: false, generation: 1 })
    const row = el.querySelector('[data-prks-role="playlist-original-url"]')!
    expect(row.textContent).toContain(url)
    expect(row.querySelector('a')?.getAttribute('href') ?? null).toBe(href)
  })

  it('renders ready, empty, and unavailable indexes independently', () => {
    window.prksOpenNewPlaylistModalFromPlaylistsPage = vi.fn()
    const main = owner('main')
    const secondary = owner('side')
    const mainHost = host()
    const sideHost = host()
    presentPlaylistsIndex({
      owner: main,
      host: mainHost,
      items: [{ id: 'PL-1', title: 'Main list', description: '', item_count: 2 }],
      generation: 4,
      shell: true,
    })
    presentPlaylistsIndex({
      owner: secondary,
      host: sideHost,
      items: [],
      generation: 1,
      shell: false,
    })
    expect(mainHost.textContent).toContain('Main list')
    expect(mainHost.textContent).toContain('2 items')
    expect(mainHost.querySelector('#prks-playlists-header-new')).not.toBeNull()
    expect(mainHost.textContent).not.toContain('No playlists yet.')
    expect(sideHost.textContent).toContain('No playlists yet.')
    expect(sideHost.querySelector('#prks-playlists-empty-new')?.textContent).toContain('New Playlist')
    expect(sideHost.querySelector('#prks-playlists-header-new')).not.toBeNull()
    sideHost.querySelector<HTMLButtonElement>('#prks-playlists-empty-new')?.click()
    expect(window.prksOpenNewPlaylistModalFromPlaylistsPage).toHaveBeenCalledOnce()
    expect(window.prksOpenNewPlaylistModalFromPlaylistsPage).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 'side' }),
    )
    expect(readRouteSurface(main)?.ownsMainShell).toBe(true)
    expect(readRouteSurface(main)?.canonicalHash).toBe('#/playlists')
    expect(readRouteSurface(secondary)?.ownsMainShell).toBe(false)
    expect(mainHost.textContent).not.toContain('No playlists yet.')

    presentPlaylistsIndex({
      owner: main,
      host: mainHost,
      availability: 'unavailable',
      items: [{ id: 'stale', title: 'Should not show', item_count: 1 }],
      generation: 5,
    })
    expect(mainHost.querySelector('[data-prks-role="offline-unavailable"]')).not.toBeNull()
    expect(mainHost.textContent).toContain('Playlists not available offline')
    expect(mainHost.textContent).not.toContain('No playlists yet.')
    expect(mainHost.textContent).not.toContain('Should not show')
    expect(sideHost.textContent).toContain('No playlists yet.')
  })

  it('shows a pending local create and an effective rename, and omits a deleted row', () => {
    const pane = owner()
    const el = host()
    presentPlaylistsIndex({
      owner: pane,
      host: el,
      items: [
        { id: 'local-1', title: 'Unsent playlist', description: '', item_count: 0 },
        { id: 'PL-2', title: 'Renamed offline', description: 'new', item_count: 1 },
      ],
      generation: 1,
    })
    expect(el.textContent).toContain('Unsent playlist')
    expect(el.textContent).toContain('0 items')
    expect(el.textContent).toContain('Renamed offline')
    expect(el.textContent).not.toContain('Deleted playlist')
    const link = el.querySelector('[data-prks-route="#/playlists/local-1"]')
    expect(link).not.toBeNull()
  })

  it('finds videos by title or channel without renumbering or narrowing the editor', async () => {
    const pane = owner()
    const el = host()
    const list = { ...playlist, items: [...playlist.items, { id: 'W3', title: 'Second take' }] }
    const render = (editing: boolean, generation: number) =>
      presentPlaylistDetail({ owner: pane, host: el, playlist: list, editing, generation })
    render(false, 1)
    const input = el.querySelector<HTMLInputElement>('.playlist-filter input')!
    const positions = () => [...el.querySelectorAll('.prks-playlist-item__number')].map(row => row.textContent)
    const search = async (text: string) => {
      input.value = text
      input.dispatchEvent(new Event('input'))
      await nextTick()
    }
    await search('SECOND')
    expect(positions()).toEqual(['2', '3'])
    await search('nothing here')
    expect(el.textContent).toContain('No videos found')
    await search('other')
    expect(positions()).toEqual(['2'])
    const open = vi.fn()
    el.querySelector('[data-pl-nav="W2"]')!.addEventListener('click', open)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    expect(open).toHaveBeenCalledOnce()
    render(true, 2)
    await flushView()
    expect(el.querySelector('.playlist-filter')).toBeNull()
    expect(positions()).toEqual(['1', '2', '3'])
    render(false, 3)
    await flushView()
    expect(positions()).toEqual(['2'])
    el.querySelector<HTMLButtonElement>('.playlist-filter button')!.click()
    await nextTick()
    expect(positions()).toEqual(['1', '2', '3'])
  })

  it('keeps the focused video search when the playlist drops below three videos', async () => {
    const pane = owner()
    const el = host()
    const list = { ...playlist, items: [...playlist.items, { id: 'W3', title: 'Second take' }] }
    presentPlaylistDetail({ owner: pane, host: el, playlist: list, editing: false, generation: 1 })
    const input = el.querySelector<HTMLInputElement>('.playlist-filter input')!
    input.focus()
    input.value = 'second'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    presentPlaylistDetail({ owner: pane, host: el, playlist: { ...list, items: list.items.slice(1) }, editing: false, generation: 2 })
    await flushView()
    el.querySelector<HTMLButtonElement>('.playlist-filter button')!.click()
    await nextTick()
    expect(el.querySelectorAll('.prks-playlist-item__number')).toHaveLength(2)
    expect(document.activeElement).toBe(el.querySelector('.playlist-filter input'))
  })

  it('renders detail states from the projection', () => {
    const pane = owner()
    const el = host()
    presentPlaylistDetail({
      owner: pane,
      host: el,
      playlist,
      editing: false,
      generation: 1,
    })
    expect(el.querySelector('.prks-playlist-detail')).not.toBeNull()
    expect(el.textContent).toContain('Course')
    expect(el.textContent).toContain('A description')
    expect(el.textContent).toContain('First')
    expect(el.textContent).toContain('Channel · ' + formatters().date(new Date(2021, 2, 4, 12)))
    expect(el.textContent).toContain('Second')
    expect(el.querySelector('[data-pl-nav="W1"]')).not.toBeNull()
    expect(el.querySelector('#prks-playlist-delete-btn')).not.toBeNull()
    expect(el.querySelector('#prks-playlist-edit-title')).toBeNull()
    expect(readRouteSurface(pane)?.canonicalHash).toBe('#/playlists/PL-1')

    presentPlaylistDetail({
      owner: pane,
      host: el,
      availability: 'unavailable',
      playlistId: 'PL-1',
      generation: 2,
    })
    expect(el.querySelector('[data-prks-role="offline-unavailable"]')).not.toBeNull()
    expect(el.textContent).toContain('Playlist not available offline')
    expect(el.textContent).not.toContain('Playlist not found')
    expect(el.querySelector('.prks-playlist-detail')).toBeNull()

    presentPlaylistDetail({
      owner: pane,
      host: el,
      availability: 'not-found',
      playlistId: 'missing',
      generation: 3,
    })
    expect(el.textContent).toContain('Playlist not found')
    expect(el.querySelector('[data-prks-role="offline-unavailable"]')).toBeNull()

    presentPlaylistDetail({
      owner: pane,
      host: el,
      playlist: {
        id: 'local-9',
        title: 'Unsent playlist',
        description: 'local text',
        original_url: '',
        items: [{ id: 'W9', title: 'Pending video', author_text: '', published_date: '' }],
      },
      generation: 4,
    })
    expect(el.textContent).toContain('Unsent playlist')
    expect(el.textContent).toContain('Pending video')
    expect(el.textContent).not.toContain('Playlist not found')
  })

  it('keeps a loaded video and the picker in sync across locale changes', async () => {
    let region = 'en-US'
    const runtime = createI18nRuntime({
      catalogs: bundledCatalogs(),
      languages: () => [region],
      storage: null,
    })
    vi.stubGlobal('prksI18n', runtime)
    installLocaleReactivity(runtime)
    const el = host()
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksOfflineRuntimeState = () => 'online'
    window.prksConsumeApiError = () => null
    window.prksInferWorkSourceKind = () => 'video'
    window.fetchWorks = vi.fn(async () => [{ ...playlist.items[0], id: 'W3' }])
    const pane = owner()
    pane.ui.playlistEditing = true
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    const check = (expected: string) => {
      expect(el.querySelector('.prks-playlist-item .meta-row')?.textContent).toBe(expected)
      expect(el.querySelector('.prks-playlist-add-result .meta-row')?.textContent).toBe(expected)
    }
    const date = new Date(2021, 2, 4, 12)
    const before = 'Channel · ' + formatters().date(date)
    await vi.waitFor(() => check(before))
    region = 'en-GB'
    runtime.setPreference('system')
    await nextTick()
    const after = 'Channel · ' + formatters().date(date)
    expect(after).not.toBe(before)
    check(after)
  })

  it('names actions by position and title and restores focus when leaving a rename', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksSaveWorkFieldDurably = vi.fn(async () => ({ code: '' }))
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    await nextTick()
    const rename = () => el.querySelector<HTMLButtonElement>('[data-pl-rename="W2"]')!
    expect(rename().getAttribute('aria-label')).toBe('Rename title · 2 · Second')
    expect(el.querySelector('[data-pl-up="W2"]')?.getAttribute('aria-label')).toBe('Move up · 2 · Second')
    rename().click()
    await flushView()
    const field = el.querySelector<HTMLInputElement>('#prks-pl-rename-input-W2')!
    expect(document.activeElement).toBe(field)
    expect(el.querySelector('[data-pl-remove="W2"]')).toBeNull()
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }))
    await flushView()
    expect(window.prksSaveWorkFieldDurably).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(field)
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushView()
    expect(document.activeElement).toBe(rename())
    rename().click()
    await flushView()
    const fresh = el.querySelector<HTMLInputElement>('#prks-pl-rename-input-W2')!
    fresh.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    await flushView()
    expect(window.prksSaveWorkFieldDurably).toHaveBeenCalledTimes(1)
  })

  it('follows removal to a safe action or the empty playlist search', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    const render = (items: typeof playlist.items) =>
      presentPlaylistDetail({ owner: pane, host: el, playlist: { ...playlist, items }, editing: true, generation: 1 })
    let remaining = playlist.items
    window.removeWorkFromPlaylist = vi.fn(async () => null)
    window.prksReloadPlaylistDetail = vi.fn(async () => {
      remaining = remaining.slice(1)
      render(remaining)
      return null
    })
    render(remaining)
    await nextTick()
    for (const target of ['[data-pl-rename="W2"]', '#prks-playlist-add-search']) {
      const remove = el.querySelector<HTMLButtonElement>('[data-pl-remove]')!
      remove.focus()
      remove.click()
      await flushView()
      expect(document.activeElement).toBe(el.querySelector(target))
    }
  })

  it('keeps the editor draft across a same-playlist refresh and saves dirty fields only', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    window.updatePlaylist = vi.fn(async () => ({}))
    window.prksReloadPlaylistDetail = vi.fn(async () => null)
    window.renderPlaylistDetail = vi.fn()
    window.updatePanelContent = vi.fn()
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    const title = el.querySelector<HTMLInputElement>('#prks-playlist-edit-title')
    const description = el.querySelector<HTMLTextAreaElement>('#prks-playlist-edit-desc')
    expect(title?.value).toBe('Course')
    expect(el.querySelector('#prks-playlist-add-search')).not.toBeNull()
    expect(el.querySelector('[data-pl-up="W1"]')).not.toBeNull()
    expect(el.querySelector('[data-pl-rename="W1"]')).not.toBeNull()
    description!.value = 'Edited'
    description!.dispatchEvent(new Event('input'))
    await nextTick()
    presentPlaylistDetail({
      owner: pane,
      host: el,
      playlist: { ...playlist, items: [...playlist.items].reverse() },
      editing: true,
      generation: 2,
    })
    await nextTick()
    expect(el.querySelector<HTMLTextAreaElement>('#prks-playlist-edit-desc')?.value).toBe('Edited')
    expect(el.querySelector('.prks-playlist-item .card-title')?.textContent).toBe('Second')
    el.querySelector<HTMLButtonElement>('#prks-playlist-edit-save')?.click()
    await nextTick()
    await vi.waitFor(() => expect(window.updatePlaylist).toHaveBeenCalled())
    expect(window.updatePlaylist).toHaveBeenCalledWith('PL-1', { description: 'Edited' }, {
      base: expect.objectContaining({ description: { value: 'A description', revision: 1 } }),
      still: expect.any(Function),
    })

    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 3 })
    el.querySelector<HTMLButtonElement>('#prks-playlist-edit-cancel')?.click()
    expect(pane.ui.playlistEditing).toBe(false)
    expect(window.updatePlaylist).toHaveBeenCalledTimes(1)
  })

  it('saves a title edit against the session baseline after a refresh changes the description', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    window.updatePlaylist = vi.fn(async () => ({}))
    window.prksReloadPlaylistDetail = vi.fn(async () => null)
    window.renderPlaylistDetail = vi.fn()
    window.updatePanelContent = vi.fn()
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    await nextTick()
    const title = el.querySelector<HTMLInputElement>('#prks-playlist-edit-title')
    title!.value = 'Retitled'
    title!.dispatchEvent(new Event('input'))
    await nextTick()
    presentPlaylistDetail({
      owner: pane,
      host: el,
      playlist: { ...playlist, description: 'Remote description' },
      editing: true,
      generation: 2,
    })
    await nextTick()
    expect(el.querySelector<HTMLInputElement>('#prks-playlist-edit-title')?.value).toBe('Retitled')
    expect(el.querySelector<HTMLTextAreaElement>('#prks-playlist-edit-desc')?.value).toBe('A description')
    el.querySelector<HTMLButtonElement>('#prks-playlist-edit-save')?.click()
    await vi.waitFor(() => expect(window.updatePlaylist).toHaveBeenCalled())
    expect(window.updatePlaylist).toHaveBeenCalledWith('PL-1', { title: 'Retitled' }, {
      base: expect.objectContaining({ title: { value: 'Course', revision: 1 } }),
      still: expect.any(Function),
    })
  })

  it('does not let a finished save close a later edit of the same playlist', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    let releaseSave: (value: unknown) => void = () => {}
    window.updatePlaylist = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseSave = resolve
        }),
    )
    window.prksReloadPlaylistDetail = vi.fn(async () => null)
    window.renderPlaylistDetail = vi.fn()
    window.updatePanelContent = vi.fn()
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    await nextTick()
    const description = el.querySelector<HTMLTextAreaElement>('#prks-playlist-edit-desc')
    description!.value = 'Changed on the first session'
    description!.dispatchEvent(new Event('input'))
    await nextTick()
    el.querySelector<HTMLButtonElement>('#prks-playlist-edit-save')?.click()
    await vi.waitFor(() => expect(window.updatePlaylist).toHaveBeenCalled())

    el.querySelector<HTMLButtonElement>('#prks-playlist-edit-cancel')?.click()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: false, generation: 1 })
    await nextTick()
    expect(el.querySelector('#prks-playlist-edit-title')).toBeNull()

    pane.ui.playlistEditing = true
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    await nextTick()
    const title = el.querySelector<HTMLInputElement>('#prks-playlist-edit-title')
    expect(title?.value).toBe('Course')
    title!.value = ''
    title!.dispatchEvent(new Event('input'))
    await nextTick()
    el.querySelector<HTMLButtonElement>('#prks-playlist-edit-save')?.click()
    await nextTick()
    expect(el.querySelector('#prks-playlist-edit-status')?.textContent).toContain('Title is required.')
    title!.value = 'Second session title'
    title!.dispatchEvent(new Event('input'))
    await nextTick()
    vi.mocked(window.renderPlaylistDetail).mockClear()
    vi.mocked(window.prksReloadPlaylistDetail).mockClear()
    vi.mocked(window.updatePanelContent).mockClear()

    releaseSave({})
    await flushView()
    expect(pane.ui.playlistEditing).toBe(true)
    expect(el.querySelector('#prks-playlist-edit-title')).not.toBeNull()
    expect(el.querySelector<HTMLInputElement>('#prks-playlist-edit-title')?.value).toBe('Second session title')
    expect(el.querySelector('#prks-playlist-edit-status')?.textContent).toContain('Title is required.')
    expect(window.prksReloadPlaylistDetail).not.toHaveBeenCalled()
    expect(window.renderPlaylistDetail).not.toHaveBeenCalled()
    expect(window.updatePanelContent).not.toHaveBeenCalled()
  })

  it('locks the form while its save is pending so later typing is not lost (#974)', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    let releaseSave: (value: unknown) => void = () => {}
    window.updatePlaylist = vi.fn(() => new Promise((resolve) => { releaseSave = resolve }))
    window.prksReloadPlaylistDetail = vi.fn(async () => null)
    window.renderPlaylistDetail = vi.fn()
    window.updatePanelContent = vi.fn()
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    await nextTick()
    const description = el.querySelector<HTMLTextAreaElement>('#prks-playlist-edit-desc')
    description!.value = 'Saved text'
    description!.dispatchEvent(new Event('input'))
    await nextTick()
    expect(description!.readOnly).toBe(false)
    el.querySelector<HTMLButtonElement>('#prks-playlist-edit-save')?.click()
    await vi.waitFor(() => expect(window.updatePlaylist).toHaveBeenCalled())
    await nextTick()
    for (const id of ['#prks-playlist-edit-title', '#prks-playlist-edit-desc', '#prks-playlist-edit-original-url']) {
      expect(el.querySelector<HTMLInputElement>(id)?.readOnly).toBe(true)
    }
    releaseSave({})
    await flushView()
    expect(pane.ui.playlistEditing).toBe(false)
  })

  it('keeps a pending rename from being canceled and reopened under it (#974)', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    let releaseRename: (value: null) => void = () => {}
    window.prksSaveWorkFieldDurably = vi.fn(() => new Promise<null>((resolve) => { releaseRename = resolve }))
    window.renderPlaylistDetail = vi.fn()
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    el.querySelector<HTMLButtonElement>('[data-pl-rename="W1"]')?.click()
    await nextTick()
    const input = el.querySelector<HTMLInputElement>('#prks-pl-rename-input-W1')
    input!.value = 'Renamed'
    input!.dispatchEvent(new Event('input'))
    await nextTick()
    el.querySelector<HTMLButtonElement>('[data-pl-rename-save="W1"]')?.click()
    await vi.waitFor(() => expect(window.prksSaveWorkFieldDurably).toHaveBeenCalled())
    await nextTick()
    expect(el.querySelector<HTMLInputElement>('#prks-pl-rename-input-W1')?.readOnly).toBe(true)
    expect(el.querySelector<HTMLButtonElement>('[data-pl-rename-cancel="W1"]')?.disabled).toBe(true)
    releaseRename(null)
    await flushView()
    expect(el.querySelector('#prks-pl-rename-input-W1')).toBeNull()
  })

  it('drops a canceled rename when edit ends and when the next edit starts', async () => {
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    el.querySelector<HTMLButtonElement>('[data-pl-rename="W1"]')?.click()
    await nextTick()
    const input = el.querySelector<HTMLInputElement>('#prks-pl-rename-input-W1')
    expect(input).not.toBeNull()
    input!.value = 'Draft that should not return'
    input!.dispatchEvent(new Event('input'))
    await nextTick()

    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: false, generation: 2 })
    await nextTick()
    expect(el.querySelector('#prks-pl-rename-input-W1')).toBeNull()

    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 3 })
    await nextTick()
    expect(el.querySelector('#prks-pl-rename-input-W1')).toBeNull()
    expect(el.querySelector('[data-pl-rename="W1"]')).not.toBeNull()
  })

  it('shows unavailable catalogue copy when videos cannot load', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksOfflineRuntimeState = () => 'offline'
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    await vi.waitFor(() => expect(el.textContent).toContain('Videos are not available right now.'))
    expect(el.textContent).not.toContain('No videos found')
  })

  it('opens the add-video results panel for a focused query', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksOfflineRuntimeState = () => 'online'
    window.prksConsumeApiError = () => null
    window.prksInferWorkSourceKind = () => 'video'
    window.fetchWorks = vi.fn(async () => [{ id: 'W9', title: 'Extra video' }])
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    await vi.waitFor(() => expect(el.textContent).toContain('Extra video'))

    const results = () => el.querySelector<HTMLElement>('#prks-playlist-add-results')
    expect(results()?.classList.contains('is-open')).toBe(false)
    expect(results()?.classList.contains('hidden')).toBe(true)

    const search = el.querySelector<HTMLInputElement>('#prks-playlist-add-search')
    expect(search).not.toBeNull()
    search!.value = 'Extra'
    search!.dispatchEvent(new Event('input'))
    search!.focus()
    await nextTick()

    expect(results()?.classList.contains('is-open')).toBe(true)
    expect(results()?.classList.contains('hidden')).toBe(false)
    expect(results()?.textContent).toContain('Extra video')
    expect(results()?.querySelector('button')?.textContent).toContain('Add')

    search!.value = 'zzzz-no-such-video'
    search!.dispatchEvent(new Event('input'))
    await nextTick()
    expect(results()?.classList.contains('is-open')).toBe(true)
    expect(results()?.classList.contains('hidden')).toBe(false)
    expect(results()?.textContent).toContain('No videos found')
    expect(results()?.querySelector('button')).toBeNull()

    search!.blur()
    await nextTick()
    expect(results()?.classList.contains('is-open')).toBe(false)
    expect(results()?.classList.contains('hidden')).toBe(true)
  })

  it('lists the video spelled as typed before the same title with other accents', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksOfflineRuntimeState = () => 'online'
    window.prksConsumeApiError = () => null
    window.prksInferWorkSourceKind = () => 'video'
    window.fetchWorks = vi.fn(async () => [
      ...Array.from({ length: 30 }, (_, i) => ({ id: 'V' + i, title: 'Skola' })),
      { id: 'V99', title: 'Škola' },
    ])
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    const input = el.querySelector<HTMLInputElement>('#prks-playlist-add-search')!
    input.focus()
    const buttons = () => el.querySelectorAll<HTMLButtonElement>('.prks-playlist-add-result button')
    await vi.waitFor(() => expect(buttons()).toHaveLength(30))
    input.value = 'škola'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(buttons()).toHaveLength(30)
    expect(buttons()[0].getAttribute('aria-label')).toContain('Škola')
    expect(buttons()[1].getAttribute('aria-label')).toContain('Skola')
  })

  it('keeps exact matches above the cutoff and supports channel lookup and keyboard return', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksOfflineRuntimeState = () => 'online'
    window.prksConsumeApiError = () => null
    window.prksInferWorkSourceKind = () => 'video'
    window.fetchWorks = vi.fn(async () => [
      ...Array.from({ length: 32 }, (_, i) => ({ id: 'V' + i, title: 'Early Tides ' + i })),
      { id: 'V99', title: 'Tides', author_text: 'Coastal survey', published_date: '2021-03-04' },
    ])
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    const input = el.querySelector<HTMLInputElement>('#prks-playlist-add-search')!
    input.focus()
    const buttons = () => el.querySelectorAll<HTMLButtonElement>('.prks-playlist-add-result button')
    await vi.waitFor(() => expect(buttons()).toHaveLength(30))
    for (const query of ['TIDES', 'coastal']) {
      input.value = query
      input.dispatchEvent(new Event('input'))
      await nextTick()
      expect(buttons()[0].getAttribute('aria-label')).toContain('Add Tides (Coastal survey')
    }
    expect(buttons()).toHaveLength(1)
    const expectDate = () => {
      const date = formatters().date(new Date(2021, 2, 4, 12))
      expect(buttons()[0].getAttribute('aria-label')).toContain(' Tides (Coastal survey · ' + date + ')')
      expect(el.querySelector('.prks-playlist-add-result__label')?.textContent).toContain(date)
    }
    expectDate()
    window.prksI18n!.setPreference('en-XA')
    try {
      await nextTick()
      expectDate()
    } finally {
      window.prksI18n!.setPreference('en')
      await nextTick()
    }
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    expect(document.activeElement).toBe(buttons()[0])
    buttons()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(document.activeElement).toBe(input)
    expect(input.value).toBe('coastal')
    expect(el.querySelector('#prks-playlist-add-results')?.classList.contains('hidden')).toBe(true)
    el.querySelector<HTMLButtonElement>('#prks-playlist-add-clear')!.click()
    await nextTick()
    expect(input.value).toBe('')
    expect(buttons()).toHaveLength(30)
  })

  it('returns keyboard focus to the search field after adding a video', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksOfflineRuntimeState = () => 'online'
    window.prksConsumeApiError = () => null
    window.prksInferWorkSourceKind = () => 'video'
    window.fetchWorks = vi.fn(async () => [{ id: 'V1', title: 'Tides' }])
    window.addWorkToPlaylist = vi.fn(async () => null)
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    const input = el.querySelector<HTMLInputElement>('#prks-playlist-add-search')!
    input.focus()
    const button = () => el.querySelector<HTMLButtonElement>('.prks-playlist-add-result button')
    await vi.waitFor(() => expect(button()).not.toBeNull())
    expect(button()!.getAttribute('aria-label')).toBe('Add Tides')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    expect(document.activeElement).toBe(button())
    button()!.click()
    await vi.waitFor(() => expect(el.querySelector('#prks-playlist-add-status')?.textContent).toBe('Added.'))
    await vi.waitFor(() => expect(document.activeElement).toBe(input))
  })

  it('leaves focus alone when the user moves away while a video is being added', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksOfflineRuntimeState = () => 'online'
    window.prksConsumeApiError = () => null
    window.prksInferWorkSourceKind = () => 'video'
    window.fetchWorks = vi.fn(async () => [{ id: 'V1', title: 'Tides' }])
    let finish: (value: null) => void = () => {}
    window.addWorkToPlaylist = vi.fn(() => new Promise<null>((resolve) => { finish = resolve }))
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    const input = el.querySelector<HTMLInputElement>('#prks-playlist-add-search')!
    input.focus()
    const button = () => el.querySelector<HTMLButtonElement>('.prks-playlist-add-result button')
    await vi.waitFor(() => expect(button()).not.toBeNull())
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    button()!.click()
    await vi.waitFor(() => expect(window.addWorkToPlaylist).toHaveBeenCalled())
    const elsewhere = document.createElement('input')
    document.body.append(elsewhere)
    try {
      elsewhere.focus()
      finish(null)
      await vi.waitFor(() => expect(el.querySelector('#prks-playlist-add-status')?.textContent).toBe('Added.'))
      await nextTick()
      expect(document.activeElement).toBe(elsewhere)
    } finally {
      elsewhere.remove()
    }
  })

  it('lists videos with their pending local edits applied', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksOfflineRuntimeState = () => 'online'
    window.prksConsumeApiError = () => null
    window.prksInferWorkSourceKind = () => 'video'
    window.fetchWorks = vi.fn(async () => [{ id: 'V1', title: 'Tides', author_text: 'Studio' }])
    let hydrated = false
    window.prksHydratePendingWorkMetadata = vi.fn(async () => { hydrated = true })
    window.prksEffectiveBrowseRows = (rows, projection) => {
      expect(projection).toBe('works-browse')
      return hydrated ? rows.map((row) => ({ ...(row as object), author_text: 'Lab' })) : rows
    }
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    const input = el.querySelector<HTMLInputElement>('#prks-playlist-add-search')!
    input.focus()
    const button = () => el.querySelector<HTMLButtonElement>('.prks-playlist-add-result button')
    await vi.waitFor(() => expect(button()).not.toBeNull())
    input.value = 'lab'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(button()!.getAttribute('aria-label')).toBe('Add Tides (Lab)')
    input.value = 'studio'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(button()).toBeNull()
  })

  it('moves the next keyboard add past a video it just added while the catalogue reloads', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksOfflineRuntimeState = () => 'online'
    window.prksConsumeApiError = () => null
    window.prksInferWorkSourceKind = () => 'video'
    const catalogue = [{ id: 'VA', title: 'Alpha' }, { id: 'VB', title: 'Bravo' }]
    let hold = false
    window.fetchWorks = vi.fn(() => (hold ? new Promise<typeof catalogue>(() => {}) : Promise.resolve(catalogue)))
    window.addWorkToPlaylist = vi.fn(async () => null)
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    const input = el.querySelector<HTMLInputElement>('#prks-playlist-add-search')!
    input.focus()
    const labels = () => [...el.querySelectorAll('.prks-playlist-add-result button')].map((b) => b.getAttribute('aria-label'))
    await vi.waitFor(() => expect(labels()).toEqual(['Add Alpha', 'Add Bravo']))
    hold = true
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    ;(document.activeElement as HTMLButtonElement).click()
    await vi.waitFor(() => expect(document.activeElement).toBe(input))
    expect(labels()).toEqual(['Add Bravo'])
    presentPlaylistDetail({
      owner: pane,
      host: el,
      playlist: { ...playlist, items: [...playlist.items, { id: 'VA', title: 'Alpha', author_text: '', published_date: '' }] },
      editing: true,
      generation: 1,
    })
    await nextTick()
    expect(labels()).toEqual(['Add Bravo'])
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Add Bravo')
  })

  it('finds an untitled video by the title it shows', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksOfflineRuntimeState = () => 'online'
    window.prksConsumeApiError = () => null
    window.prksInferWorkSourceKind = () => 'video'
    window.fetchWorks = vi.fn(async () => [{ id: 'W9', title: '' }])
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    await vi.waitFor(() => expect(window.fetchWorks).toHaveBeenCalled())
    const search = el.querySelector<HTMLInputElement>('#prks-playlist-add-search')!
    search.value = 'untitled'
    search.dispatchEvent(new Event('input'))
    search.focus()
    await vi.waitFor(() => expect(el.querySelector('#prks-playlist-add-results button')).not.toBeNull())
    const results = el.querySelector<HTMLElement>('#prks-playlist-add-results')!
    expect(results.textContent).toContain('Untitled')
    results.querySelector('button')!.focus()
    await nextTick()
    expect(results.classList.contains('is-open')).toBe(true)
    el.querySelector<HTMLInputElement>('#prks-playlist-edit-title')!.focus()
    await nextTick()
    expect(results.classList.contains('hidden')).toBe(true)
  })

  it('opens the unavailable catalogue message in the add-video panel', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksOfflineRuntimeState = () => 'offline'
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    await vi.waitFor(() => expect(el.textContent).toContain('Videos are not available right now.'))

    el.querySelector<HTMLInputElement>('#prks-playlist-add-search')?.dispatchEvent(new FocusEvent('focus'))
    await nextTick()
    const results = el.querySelector('#prks-playlist-add-results')
    expect(results?.classList.contains('is-open')).toBe(true)
    expect(results?.classList.contains('hidden')).toBe(false)
    expect(results?.textContent).toContain('Videos are not available right now.')
    expect(results?.textContent).not.toContain('No videos found')
  })

  it('reloads addable videos when the runtime comes online and keeps the draft', async () => {
    const listeners = new Set<(state: string) => void>()
    window.prksOfflineRuntimeSubscribe = (fn) => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    }
    let runtime = 'offline'
    window.prksOfflineRuntimeState = () => runtime
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksConsumeApiError = () => null
    window.prksInferWorkSourceKind = () => 'video'
    window.fetchWorks = vi.fn(async () => [])
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    const title = el.querySelector<HTMLInputElement>('#prks-playlist-edit-title')
    title!.value = 'Draft title'
    title!.dispatchEvent(new Event('input'))
    await vi.waitFor(() => expect(el.textContent).toContain('Videos are not available right now.'))
    expect(el.textContent).not.toContain('No videos found')
    expect(window.fetchWorks).not.toHaveBeenCalled()

    window.fetchWorks = vi.fn(async () => [{ id: 'W9', title: 'Now online' }])
    runtime = 'online'
    listeners.forEach((fn) => fn('online'))
    await vi.waitFor(() => expect(el.textContent).toContain('Now online'))
    expect(el.textContent).not.toContain('Videos are not available right now.')
    expect(el.textContent).not.toContain('No videos found')
    expect(el.querySelector('#prks-playlist-edit-title')).not.toBeNull()
    expect(el.querySelector<HTMLInputElement>('#prks-playlist-edit-title')?.value).toBe('Draft title')

    window.addWorkToPlaylist = vi.fn(async () => null)
    el.querySelector<HTMLButtonElement>('.prks-playlist-add-result button')!.click()
    const status = () => el.querySelector('#prks-playlist-add-status')?.textContent
    await vi.waitFor(() => expect(status()).toBe('Added.'))
    window.prksI18n!.setPreference('en-XA')
    try {
      await vi.waitFor(() => expect(status()).toContain('⟦'))
    } finally {
      window.prksI18n!.setPreference('en')
    }
  })

  it('discards a catalogue that finishes after this detail no longer owns the route', async () => {
    const listeners = new Set<(state: string) => void>()
    window.prksOfflineRuntimeSubscribe = (fn) => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    }
    let runtime = 'offline'
    window.prksOfflineRuntimeState = () => runtime
    let owns = true
    window.prksTabContextOwnsEntityRoute = () => owns
    window.prksConsumeApiError = () => null
    window.prksInferWorkSourceKind = () => 'video'
    window.fetchWorks = vi.fn(async () => [])
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    await vi.waitFor(() => expect(el.textContent).toContain('Videos are not available right now.'))

    let release: (rows: Array<{ id?: string; title?: string }>) => void = () => {}
    window.fetchWorks = vi.fn(
      () =>
        new Promise<Array<{ id?: string; title?: string }>>((resolve) => {
          release = resolve
        }),
    )
    runtime = 'online'
    listeners.forEach((fn) => fn('online'))
    await vi.waitFor(() => expect(window.fetchWorks).toHaveBeenCalled())
    owns = false
    release([{ id: 'W9', title: 'Stale video' }])
    await flushView()
    expect(el.textContent).not.toContain('Stale video')
    expect(el.textContent).toContain('Videos are not available right now.')
    expect(el.textContent).not.toContain('No videos found')
    expect(el.querySelector('#prks-playlist-edit-title')).not.toBeNull()
  })

  it('marks awaited playlist controls busy until the request settles', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksOfflineRuntimeState = () => 'online'
    window.prksConsumeApiError = () => null
    window.prksInferWorkSourceKind = () => 'video'
    window.fetchWorks = vi.fn(async () => [{ id: 'W9', title: 'Extra video' }])
    window.prksReloadPlaylistDetail = vi.fn(async () => null)
    window.renderPlaylistDetail = vi.fn()
    window.updatePanelContent = vi.fn()
    let releaseSave: (value: unknown) => void = () => {}
    let releaseReorder: (value: unknown) => void = () => {}
    let releaseAdd: (value: unknown) => void = () => {}
    let releaseRemove: (value: unknown) => void = () => {}
    let releaseRename: (value: { code?: string; error?: string } | null) => void = () => {}
    window.updatePlaylist = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseSave = resolve
        }),
    )
    window.reorderPlaylist = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseReorder = resolve
        }),
    )
    window.addWorkToPlaylist = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseAdd = resolve
        }),
    )
    window.removeWorkFromPlaylist = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseRemove = resolve
        }),
    )
    window.prksSaveWorkFieldDurably = vi.fn(
      () =>
        new Promise<{ code?: string; error?: string } | null>((resolve) => {
          releaseRename = resolve
        }),
    )
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    await nextTick()
    expect(el.querySelector<HTMLButtonElement>('[data-pl-up="W1"]')?.disabled).toBe(true)
    expect(el.querySelector<HTMLButtonElement>('[data-pl-down="W2"]')?.disabled).toBe(true)
    const up = () => el.querySelector<HTMLButtonElement>('[data-pl-up="W2"]')
    expect(up()?.disabled).toBe(false)
    const description = el.querySelector<HTMLTextAreaElement>('#prks-playlist-edit-desc')
    description!.value = 'Changed while saving'
    description!.dispatchEvent(new Event('input'))
    await nextTick()

    el.querySelector<HTMLButtonElement>('#prks-playlist-edit-save')?.click()
    await nextTick()
    const saveBtn = el.querySelector<HTMLButtonElement>('#prks-playlist-edit-save')
    expect(saveBtn?.getAttribute('aria-busy')).toBe('true')
    expect(saveBtn?.disabled).toBe(true)
    expect(saveBtn?.textContent).toContain('Saving…')
    expect(el.querySelector<HTMLButtonElement>('[data-pl-down="W1"]')?.disabled).toBe(true)
    expect(el.querySelector('[data-pl-down="W1"]')?.getAttribute('aria-busy')).toBeNull()
    releaseSave({})
    await flushView()
    expect(saveBtn?.getAttribute('aria-busy')).toBeNull()
    expect(saveBtn?.disabled).toBe(false)
    expect(saveBtn?.textContent).toContain('Save')

    el.querySelector<HTMLButtonElement>('[data-pl-down="W1"]')?.click()
    await nextTick()
    const down = el.querySelector<HTMLButtonElement>('[data-pl-down="W1"]')
    expect(down?.getAttribute('aria-busy')).toBe('true')
    expect(down?.disabled).toBe(true)
    expect(down?.closest('.prks-playlist-item')?.querySelector('.prks-playlist-item__progress')?.textContent).toContain('Reordering…')
    expect(el.querySelector('.prks-playlist-detail__list > [role="status"]')?.textContent).toBe('Reordering…')
    expect(up()?.disabled).toBe(true)
    expect(up()?.getAttribute('aria-busy')).toBeNull()
    releaseReorder(null)
    await flushView()
    expect(down?.getAttribute('aria-busy')).toBeNull()
    expect(down?.disabled).toBe(false)
    expect(up()?.disabled).toBe(false)

    el.querySelector<HTMLInputElement>('#prks-playlist-add-search')?.dispatchEvent(new FocusEvent('focus'))
    await vi.waitFor(() => expect(el.textContent).toContain('Extra video'))
    const addBtn = el.querySelector<HTMLButtonElement>('#prks-playlist-add-results button')
    addBtn?.click()
    await nextTick()
    expect(addBtn?.getAttribute('aria-busy')).toBe('true')
    expect(addBtn?.disabled).toBe(true)
    expect(addBtn?.textContent).toContain('Adding…')
    releaseAdd(null)
    await flushView()
    expect(addBtn?.isConnected).toBe(false)
    expect(el.querySelector('#prks-playlist-add-status')?.textContent).toBe('Added.')

    el.querySelector<HTMLButtonElement>('[data-pl-remove="W2"]')?.click()
    await nextTick()
    const removeBtn = el.querySelector<HTMLButtonElement>('[data-pl-remove="W2"]')
    expect(removeBtn?.getAttribute('aria-busy')).toBe('true')
    expect(removeBtn?.disabled).toBe(true)
    expect(removeBtn?.closest('.prks-playlist-item')?.querySelector('.prks-playlist-item__progress')?.textContent).toContain('Removing…')
    expect(el.querySelector('.prks-playlist-detail__list > [role="status"]')?.textContent).toBe('Removing…')
    releaseRemove(null)
    await flushView()
    expect(removeBtn?.getAttribute('aria-busy')).toBeNull()
    expect(removeBtn?.disabled).toBe(false)

    el.querySelector<HTMLButtonElement>('[data-pl-rename="W1"]')?.click()
    await nextTick()
    el.querySelector<HTMLButtonElement>('[data-pl-rename-save="W1"]')?.click()
    await nextTick()
    const renameBtn = el.querySelector<HTMLButtonElement>('[data-pl-rename-save="W1"]')
    expect(renameBtn?.getAttribute('aria-busy')).toBe('true')
    expect(renameBtn?.disabled).toBe(true)
    expect(renameBtn?.closest('.prks-playlist-item')?.querySelector('.prks-playlist-item__progress')?.textContent).toContain('Renaming…')
    expect(el.querySelector('.prks-playlist-detail__list > [role="status"]')?.textContent).toBe('Renaming…')
    releaseRename({ code: '' })
    await flushView()
    expect(el.querySelector('[data-pl-rename-save="W1"]')).toBeNull()
    expect(el.querySelector('[data-pl-rename="W1"]')).not.toBeNull()
  })

  it('does not let a finished action from playlist A change playlist B', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksOfflineRuntimeState = () => 'online'
    window.prksConsumeApiError = () => null
    window.prksInferWorkSourceKind = () => 'video'
    window.fetchWorks = vi.fn(async () => [{ id: 'W9', title: 'Extra video' }])
    window.prksReloadPlaylistDetail = vi.fn(async () => null)
    window.renderPlaylistDetail = vi.fn()
    window.updatePanelContent = vi.fn()
    window.prksAlertMessage = vi.fn()
    let releaseAdd: (value: unknown) => void = () => {}
    window.addWorkToPlaylist = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseAdd = resolve
        }),
    )
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    el.querySelector<HTMLInputElement>('#prks-playlist-add-search')?.dispatchEvent(new FocusEvent('focus'))
    await vi.waitFor(() => expect(el.querySelector('#prks-playlist-add-results button')).not.toBeNull())
    el.querySelector<HTMLButtonElement>('#prks-playlist-add-results button')?.click()
    await vi.waitFor(() => expect(window.addWorkToPlaylist).toHaveBeenCalled())

    const other = { ...playlist, id: 'PL-2', title: 'Other playlist' }
    presentPlaylistDetail({ owner: pane, host: el, playlist: other, editing: true, generation: 2 })
    await nextTick()
    const search = el.querySelector<HTMLInputElement>('#prks-playlist-add-search')
    search!.value = 'keep-b'
    search!.dispatchEvent(new Event('input'))
    search!.dispatchEvent(new FocusEvent('focus'))
    await nextTick()
    releaseAdd(null)
    await flushView()
    expect(el.querySelector<HTMLInputElement>('#prks-playlist-add-search')?.value).toBe('keep-b')
    expect(el.textContent).not.toContain('Added.')
    expect(el.querySelector('#prks-playlist-add-results')?.classList.contains('hidden')).toBe(false)
    expect(el.textContent).toContain('Other playlist')
  })

  it('does not let a finished save or rename from playlist A change playlist B', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    window.prksReloadPlaylistDetail = vi.fn(async () => null)
    window.renderPlaylistDetail = vi.fn()
    window.updatePanelContent = vi.fn()
    window.prksAlertMessage = vi.fn()
    let releaseSave: (value: unknown) => void = () => {}
    window.updatePlaylist = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseSave = resolve
        }),
    )
    const pane = owner()
    pane.ui.playlistEditing = true
    const el = host()
    const other = { ...playlist, id: 'PL-2', title: 'Other playlist' }
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 1 })
    await nextTick()
    const saveBtn = el.querySelector<HTMLButtonElement>('#prks-playlist-edit-save')
    expect(saveBtn?.disabled).toBe(false)
    expect(el.querySelector<HTMLInputElement>('#prks-playlist-edit-title')?.value).toBe('Course')
    const description = el.querySelector<HTMLTextAreaElement>('#prks-playlist-edit-desc')
    description!.value = 'Changed on A'
    description!.dispatchEvent(new Event('input'))
    await nextTick()
    saveBtn?.click()
    await vi.waitFor(() => expect(window.updatePlaylist).toHaveBeenCalled())
    presentPlaylistDetail({ owner: pane, host: el, playlist: other, editing: true, generation: 2 })
    await nextTick()
    const title = el.querySelector<HTMLInputElement>('#prks-playlist-edit-title')
    title!.value = ''
    title!.dispatchEvent(new Event('input'))
    await nextTick()
    el.querySelector<HTMLButtonElement>('#prks-playlist-edit-save')?.click()
    await nextTick()
    expect(el.querySelector('#prks-playlist-edit-status')?.textContent).toContain('Title is required.')
    releaseSave({})
    await flushView()
    expect(el.querySelector('#prks-playlist-edit-status')?.textContent).toContain('Title is required.')

    let releaseRename: (value: { code?: string; error?: string } | null) => void = () => {}
    window.prksSaveWorkFieldDurably = vi.fn(
      () =>
        new Promise<{ code?: string; error?: string } | null>((resolve) => {
          releaseRename = resolve
        }),
    )
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: true, generation: 3 })
    await nextTick()
    el.querySelector<HTMLButtonElement>('[data-pl-rename="W1"]')?.click()
    await nextTick()
    el.querySelector<HTMLButtonElement>('[data-pl-rename-save="W1"]')?.click()
    await vi.waitFor(() => expect(window.prksSaveWorkFieldDurably).toHaveBeenCalled())
    presentPlaylistDetail({ owner: pane, host: el, playlist: other, editing: true, generation: 4 })
    await nextTick()
    el.querySelector<HTMLButtonElement>('[data-pl-rename="W1"]')?.click()
    await nextTick()
    const renameInput = el.querySelector<HTMLInputElement>('#prks-pl-rename-input-W1')
    renameInput!.value = 'B keeps this title'
    renameInput!.dispatchEvent(new Event('input'))
    await nextTick()
    releaseRename({ code: '' })
    await flushView()
    expect(el.querySelector<HTMLInputElement>('#prks-pl-rename-input-W1')?.value).toBe('B keeps this title')
    expect(window.prksAlertMessage).not.toHaveBeenCalled()
  })

  it('owns the delete busy label and clears it when the playlist changes', async () => {
    window.prksTabContextOwnsEntityRoute = () => true
    let release: (() => void) | undefined
    window.deletePlaylistFromDetail = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    const pane = owner()
    const el = host()
    presentPlaylistDetail({ owner: pane, host: el, playlist, editing: false, generation: 1 })
    el.querySelector<HTMLButtonElement>('#prks-playlist-delete-btn')?.click()
    await vi.waitFor(() =>
      expect(el.querySelector('#prks-playlist-delete-btn')?.textContent).toContain('Deleting…'),
    )
    expect(el.querySelector<HTMLButtonElement>('#prks-playlist-delete-btn')?.disabled).toBe(true)

    presentPlaylistDetail({
      owner: pane,
      host: el,
      playlist: { ...playlist, id: 'PL-2', title: 'Other' },
      editing: false,
      generation: 2,
    })
    await nextTick()
    const next = el.querySelector<HTMLButtonElement>('#prks-playlist-delete-btn')
    expect(next?.textContent).toContain('Delete playlist')
    expect(next?.textContent).not.toContain('Deleting…')
    expect(next?.disabled).toBe(false)
    release?.()
  })

  it('activates an index row on Enter', () => {
    const pane = owner('main')
    const el = host()
    presentPlaylistsIndex({
      owner: pane,
      host: el,
      items: [{ id: 'PL-1', title: 'Main list', description: '', item_count: 2 }],
      generation: 1,
    })
    const row = el.querySelector<HTMLElement>('[data-prks-route="#/playlists/PL-1"]')
    expect(row?.getAttribute('role')).toBe('link')
    expect(row?.getAttribute('tabindex')).toBe('0')
    const clicks = vi.fn()
    row?.addEventListener('click', clicks)
    row?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(clicks).toHaveBeenCalledOnce()
  })

  it('keeps the index host across a retained refresh and unmounts a failed one', async () => {
    const cleanups = new Set<() => void>()
    const pane: {
      tabId: string
      isCurrent: () => boolean
      registerCleanup: (fn: () => void) => () => void
      [PLAYLISTS_RETAIN_SURFACE_KEY]?: boolean
    } = {
      tabId: 'coord',
      isCurrent: () => true,
      registerCleanup(fn) {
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
    presentPlaylistsIndex({
      owner: pane,
      host: routeHost,
      items: [{ id: 'PL-1', title: 'Kept', description: '', item_count: 1 }],
      generation: 1,
    })
    expect(routeHost.querySelector('[data-prks-playlists-index-view]')).not.toBeNull()

    pane[PLAYLISTS_RETAIN_SURFACE_KEY] = true
    const drained = Array.from(cleanups)
    cleanups.clear()
    drained.forEach((fn) => fn())
    pane[PLAYLISTS_RETAIN_SURFACE_KEY] = false
    expect(cleanups.size).toBe(1)
    expect(routeHost.textContent).toContain('Kept')

    presentPlaylistsIndex({
      owner: pane,
      host: routeHost,
      items: [{ id: 'PL-1', title: 'Refreshed', description: '', item_count: 1 }],
      generation: 2,
    })
    await nextTick()
    expect(routeHost.textContent).toContain('Refreshed')
    expect(routeHost.querySelector('[data-prks-playlists-index-view]')).not.toBeNull()

    pane[PLAYLISTS_RETAIN_SURFACE_KEY] = true
    const failed = Array.from(cleanups)
    cleanups.clear()
    failed.forEach((fn) => fn())
    pane[PLAYLISTS_RETAIN_SURFACE_KEY] = false
    dismissRouteSurface(pane)
    expect(routeHost.querySelector('[data-prks-playlists-index-view]')).toBeNull()
    expect(readRouteSurface(pane)?.mounted).toBe(false)
    contentDiv.innerHTML = '<p><button type="button" id="prks-route-retry">Retry</button></p>'
    expect(contentDiv.querySelector('#prks-route-retry')).not.toBeNull()
    expect(contentDiv.querySelector('[data-prks-playlists-index-view]')).toBeNull()
    expect(document.body.querySelector('[data-prks-playlists-index-view]')).toBeNull()
  })

  it('unmounts one owner without affecting the other', () => {
    const a = owner('a')
    const b = owner('b')
    const aHost = host()
    const bHost = host()
    presentPlaylistsIndex({
      owner: a,
      host: aHost,
      items: [{ id: '1', title: 'Alpha', description: '', item_count: 1 }],
      generation: 1,
    })
    presentPlaylistDetail({
      owner: b,
      host: bHost,
      playlist: { ...playlist, id: 'PL-2', title: 'Beta' },
      generation: 1,
    })
    dismissRouteSurface(a)
    expect(aHost.querySelector('[data-prks-playlists-index-view]')).toBeNull()
    expect(bHost.textContent).toContain('Beta')
  })

  it('registers bridges onto the host that stored the request', () => {
    const el = host()
    const decoy = host()
    el.setAttribute('data-prks-vue-route-host', 'true')
    decoy.setAttribute('data-prks-vue-route-host', 'true')
    const pane = owner('early')
    ;(el as HTMLElement & { __prksVueRouteRequest?: object }).__prksVueRouteRequest = {
      feature: 'playlists',
      owner: pane,
      host: decoy,
      items: [{ id: 'PL-1', title: 'Early', description: '', item_count: 1 }],
      generation: 1,
      shell: true,
    }
    registerPlaylistsBridge(window)
    expect(window.prksVuePresentRoute).toBeTypeOf('function')
    expect(el.textContent).toContain('Early')
    expect(decoy.textContent).not.toContain('Early')
  })
})
