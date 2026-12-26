import '../../../../frontend/js/research-links.js'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dismissRouteSurface, readRouteSurface } from '../../route-surface/lifecycle'
import {
  POSITIONS_RETAIN_SURFACE_KEY,
  presentPositionDetail,
  presentPositionsIndex,
  registerPositionsBridge,
  resetPositionsSessionForTests,
} from './session'

afterEach(() => {
  sessionStorage.clear()
  resetPositionsSessionForTests()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  delete window.prksVuePresentRoute
  delete window.prksVueDismissRoute
  delete window.prksPageHeaderIconHtml
  delete window.prksIcon
  delete window.prksRefreshIcons
  delete window.prksResearchMarkdownHtml
  delete window.prksEscapeHtml
})

function host(): HTMLElement {
  const el = document.createElement('div')
  document.body.appendChild(el)
  return el
}

function owner(tabId = 'tab') {
  return { tabId, isCurrent: () => true }
}

function paintHelpers(): void {
  window.prksPageHeaderIconHtml = () => ''
  window.prksIcon = () => '<svg data-icon="flag"></svg>'
  window.prksRefreshIcons = () => {}
  window.prksEscapeHtml = (value) =>
    String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
  window.prksResearchMarkdownHtml = (text) => `<p>${text || ''}</p>`
}

describe('Positions route bridge', () => {
  it('renders independent Main and Secondary index owners', () => {
    paintHelpers()
    const main = owner('main')
    const secondary = owner('side')
    const mainHost = host()
    const secondaryHost = host()
    presentPositionsIndex({
      owner: main,
      host: mainHost,
      items: [{ id: 'P1', name: 'Main Position', description: '' }],
      generation: 4,
      shell: true,
    })
    presentPositionsIndex({
      owner: secondary,
      host: secondaryHost,
      items: [{ id: 'P2', name: 'Side Position', description: '' }],
      generation: 1,
      shell: false,
    })
    const mainTitle = mainHost.querySelector('.prks-page-title')?.textContent || ''
    expect(mainTitle).toContain('Positions')
    expect(mainHost.textContent).toContain('Main Position')
    expect(secondaryHost.textContent?.includes('Side Position')).toBe(true)
    expect(mainHost.textContent?.includes('Side Position')).toBe(false)
    const mainSurface = readRouteSurface(main)
    expect(mainSurface?.name).toBe('positions')
    expect(mainSurface?.canonicalHash).toBe('#/positions')
    expect(mainSurface?.ownsMainShell).toBe(true)
    expect(readRouteSurface(secondary)?.ownsMainShell).toBe(false)
  })

  it('paints ready, empty, and unavailable index states without fetch', () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    paintHelpers()
    const pane = owner()
    const el = host()
    presentPositionsIndex({
      owner: pane,
      host: el,
      items: [],
      generation: 1,
    })
    expect(el.textContent).toContain('No Positions yet.')
    expect(el.querySelector('#prks-position-new-empty')).not.toBeNull()
    presentPositionsIndex({
      owner: pane,
      host: el,
      availability: 'unavailable',
      items: [{ id: 'stale', name: 'Should not show' }],
      generation: 2,
    })
    expect(el.querySelector('[data-prks-role="offline-unavailable"]')).not.toBeNull()
    expect(el.textContent).not.toContain('No Positions yet.')
    expect(el.textContent).not.toContain('Should not show')
    expect(el.querySelector('#prks-position-new')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('ignores Enter for canonical whitespace in a one-record list', async () => {
    paintHelpers()
    const el = host()
    presentPositionsIndex({
      owner: owner('single'),
      host: el,
      items: [{ id: 'P1', name: 'Only position', description: '' }],
      generation: 1,
    })
    const input = el.querySelector<HTMLInputElement>('#prks-position-search')!
    const link = el.querySelector<HTMLAnchorElement>('a.prks-research-row')!
    const click = vi.spyOn(link, 'click').mockImplementation(() => {})
    for (const query of ['\u0085', '\u001c', 'Only']) {
      input.value = query
      input.dispatchEvent(new Event('input'))
      await nextTick()
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
      expect(click).toHaveBeenCalledTimes(query === 'Only' ? 1 : 0)
      expect(el.querySelector('.prks-scope-line')?.textContent).toBe(query === 'Only' ? '1 of 1 matching' : '1')
    }
    input.value = '\uFEFF'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(el.querySelector('.prks-scope-line')?.textContent).toBe('0 of 1 matching')
    expect(el.querySelector('a.prks-research-row')).toBeNull()
  })

  it('searches Positions by name and description and shows the search-only empty state', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    paintHelpers()
    const pane = owner('search')
    const el = host()
    presentPositionsIndex({
      owner: pane,
      host: el,
      items: [
        { id: 'P1', name: 'Unrelated Position', description: '' },
        { id: 'P2', name: 'Other Position', description: 'A distinctive research phrase about standardization.' },
      ],
      generation: 1,
    })
    const search = el.querySelector<HTMLInputElement>('#prks-position-search')
    expect(search).not.toBeNull()
    const visibleRows = () => Array.from(el.querySelectorAll('#prks-position-rows .prks-research-row'))
    expect(visibleRows()).toHaveLength(2)

    search!.value = 'Unrelated Position'
    search!.dispatchEvent(new Event('input'))
    await nextTick()
    expect(visibleRows()).toHaveLength(1)
    expect(visibleRows()[0]?.textContent).toContain('Unrelated Position')

    search!.value = 'standardization'
    search!.dispatchEvent(new Event('input'))
    await nextTick()
    expect(visibleRows()).toHaveLength(1)
    expect(visibleRows()[0]?.textContent).toContain('Other Position')

    search!.value = 'no-such-position-text'
    search!.dispatchEvent(new Event('input'))
    await nextTick()
    expect(visibleRows()).toHaveLength(0)
    expect(el.querySelector('#prks-position-rows .prks-research-index__empty .meta-row')?.textContent?.trim()).toBe(
      'No Positions match “no-such-position-text”.',
    )
    expect(el.querySelector('#prks-position-new-empty')).toBeNull()
    expect(el.querySelector('[data-research-search-clear]')).not.toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not repaint a dismissed generation and drops the tree on unmount', async () => {
    paintHelpers()
    const pane = owner()
    const el = host()
    presentPositionsIndex({
      owner: pane,
      host: el,
      items: [{ id: 'a', name: 'A', description: '' }],
      generation: 2,
    })
    dismissRouteSurface(pane)
    expect(el.querySelector('[data-prks-positions-index-view]')).toBeNull()
    presentPositionsIndex({
      owner: pane,
      host: el,
      items: [{ id: 'b', name: 'B', description: '' }],
      generation: 2,
    })
    await nextTick()
    expect(el.textContent).not.toContain('B')
    presentPositionsIndex({
      owner: pane,
      host: el,
      items: [{ id: 'b', name: 'B', description: '' }],
      generation: 3,
    })
    expect(el.textContent).toContain('B')
  })

  it('filters verdicts within one pane and clears a stale choice on refresh', async () => {
    paintHelpers()
    const pane = owner()
    const el = host()
    const other = host()
    const rows = [
      { id: 'A1', name: 'One', kind: 'argument', verdict_id: 'supports', verdict_label: 'Supports' },
      { id: 'A2', name: 'Two', kind: 'stance', verdict_id: 'prior', verdict_label: 'Prior' },
      { id: 'A3', name: 'Three', kind: 'argument', verdict_id: 'supports', verdict_label: 'Supports' },
    ]
    const position = { id: 'P1', name: 'Test', description: '', arguments: rows }
    presentPositionDetail({ owner: owner('second'), host: other, position, generation: 1 })
    const show = (id = 'P1', items = rows) => presentPositionDetail({
      owner: pane, host: el, position: { ...position, id, arguments: items }, generation: 1,
    })
    show()
    const filters = () => el.querySelectorAll<HTMLButtonElement>('.position-verdicts button')
    const links = () => el.querySelectorAll('a.prks-research-row')
    el.querySelector<HTMLButtonElement>('.position-jump')!.click()
    expect(document.activeElement).toBe(el.querySelector('#prks-position-args-h'))
    expect(filters()[1]?.textContent).toContain('Supports 2')
    filters()[2]!.click()
    await nextTick()
    expect(links()).toHaveLength(1)
    expect(links()[0]?.getAttribute('href')).toBe('#/arguments/A2')
    expect(el.querySelector('#prks-position-args-h')?.parentElement?.querySelector('.research-entity__section-count')?.textContent).toBe('3')
    expect(filters()[2]?.getAttribute('aria-pressed')).toBe('true')
    expect(other.querySelectorAll('a.prks-research-row')).toHaveLength(3)
    filters()[0]!.click()
    await nextTick()
    expect(links()).toHaveLength(3)
    filters()[2]!.click()
    await nextTick()
    show('P1', [rows[0]!])
    await nextTick()
    expect(filters()).toHaveLength(0)
    expect(links()).toHaveLength(1)
    show()
    expect(links()).toHaveLength(3)
    filters()[2]!.click()
    await nextTick()
    show('P2')
    await nextTick()
    expect(links()).toHaveLength(3)
  })

  it('keeps keyboard focus in the verdicts when a refresh removes the focused one', async () => {
    paintHelpers()
    const pane = owner()
    const el = host()
    const rows = [
      { id: 'A1', name: 'One', kind: 'argument', verdict_id: 'supports', verdict_label: 'Supports' },
      { id: 'A2', name: 'Two', kind: 'argument', verdict_id: 'opposes', verdict_label: 'Opposes' },
      { id: 'A3', name: 'Three', kind: 'stance', verdict_id: 'prior', verdict_label: 'Prior' },
    ]
    const show = (items = rows) => presentPositionDetail({
      owner: pane, host: el, position: { id: 'P1', name: 'Test', description: '', arguments: items }, generation: 1,
    })
    const verdict = (id: string) => el.querySelector<HTMLButtonElement>(`.position-verdicts [data-verdict="${id}"]`)
    show()
    verdict('opposes')!.focus()
    verdict('opposes')!.click()
    await nextTick()
    show([rows[0]!, rows[2]!])
    await nextTick()
    await nextTick()
    expect(verdict('opposes')).toBeNull()
    expect(document.activeElement).toBe(verdict(''))
    expect(verdict('')!.getAttribute('aria-pressed')).toBe('true')

    show()
    await nextTick()
    verdict('prior')!.focus()
    show([rows[0]!])
    await nextTick()
    await nextTick()
    expect(el.querySelector('.position-verdicts')).toBeNull()
    expect(document.activeElement).toBe(el.querySelector('#prks-position-args-h'))

    show()
    await nextTick()
    const link = el.querySelector<HTMLElement>('a.prks-research-row')!
    link.focus()
    show([rows[0]!, rows[2]!])
    await nextTick()
    await nextTick()
    expect(document.activeElement).toBe(link)
  })

  it('paints detail ready, not-found, and unavailable without fetch', () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    paintHelpers()
    const pane = owner()
    const el = host()
    presentPositionDetail({
      owner: pane,
      host: el,
      position: {
        id: 'P9',
        name: 'Nine',
        description: 'A definition',
        arguments: [
          { id: 'A1', name: 'Pending argument name', kind: 'argument', verdict_label: 'Supports' },
        ],
      },
      positionId: 'P9',
      generation: 1,
    })
    expect(el.querySelector('#prks-position-view-graph')).not.toBeNull()
    expect(el.textContent).toContain('Nine')
    expect(el.textContent).toContain('Pending argument name')
    // The route paints a native, navigable Argument link; it does not impose
    // a Position-specific offline gate. Real offline navigation remains E2E.
    const argumentLink = el.querySelector<HTMLAnchorElement>(
      '[data-prks-role="position-argument-link"]',
    )
    expect(argumentLink).not.toBeNull()
    expect(argumentLink?.getAttribute('href')).toBe('#/arguments/A1')
    expect(argumentLink?.classList.contains('prks-research-row')).toBe(true)
    expect(argumentLink?.textContent).toContain('Pending argument name')
    expect(argumentLink?.textContent).toContain('Argument')
    expect(argumentLink?.textContent).toContain('Supports')
    expect(el.querySelector('#prks-position-args-h')?.parentElement?.querySelector('.research-entity__section-count')?.textContent).toBe('1')
    expect(argumentLink?.getAttribute('aria-disabled')).toBeNull()
    expect(argumentLink?.getAttribute('title')).toBeNull()
    expect(argumentLink?.hasAttribute('disabled')).toBe(false)
    expect(el.querySelector('#prks-position-view-graph')?.hasAttribute('disabled')).toBe(false)
    expect(Array.from(el.querySelectorAll('*')).some(
      (node) => '__prksPositionArgumentGuardBound' in node,
    )).toBe(false)
    expect(el.querySelector('.research-md')?.textContent).toContain('A definition')
    expect(readRouteSurface(pane)?.canonicalHash).toBe('#/positions/P9')
    expect(fetchMock).not.toHaveBeenCalled()

    presentPositionDetail({
      owner: pane,
      host: el,
      availability: 'not-found',
      positionId: 'missing',
      generation: 2,
    })
    expect(el.textContent).toContain('Position not found')
    expect(el.querySelector('a[href="#/positions"]')).not.toBeNull()

    presentPositionDetail({
      owner: pane,
      host: el,
      availability: 'unavailable',
      position: { id: 'P9', name: 'Nine' },
      positionId: 'P9',
      generation: 3,
    })
    expect(el.querySelector('[data-prks-role="offline-unavailable"]')).not.toBeNull()
    expect(el.textContent).not.toContain('Nine')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('shows a pending local Position that has no arguments snapshot', () => {
    paintHelpers()
    const pane = owner('local')
    const el = host()
    presentPositionDetail({
      owner: pane,
      host: el,
      position: { id: 'P-local', name: 'Unsent claim', description: '' },
      positionId: 'P-local',
      generation: 1,
    })
    expect(el.textContent).toContain('Unsent claim')
    expect(el.textContent).toContain('No description yet.')
    expect(el.textContent).toContain('No Arguments or Stances target this Position yet.')
    expect(readRouteSurface(pane)?.canonicalHash).toBe('#/positions/P-local')
  })

  it('refreshes an effective rename and argument-name overlay without keeping the previous name', async () => {
    paintHelpers()
    const pane = owner('detail')
    const el = host()
    presentPositionDetail({
      owner: pane,
      host: el,
      position: {
        id: 'P1',
        name: 'Original title',
        description: 'before',
        arguments: [{ id: 'A1', name: 'Server argument', kind: 'stance', verdict_label: 'Old' }],
      },
      generation: 1,
    })
    expect(el.textContent).toContain('Original title')
    presentPositionDetail({
      owner: pane,
      host: el,
      position: {
        id: 'P1',
        name: 'Renamed title',
        description: 'after the edit',
        arguments: [{ id: 'A1', name: 'Pending argument name', kind: 'stance', verdict_label: 'New' }],
      },
      generation: 2,
    })
    await nextTick()
    expect(el.textContent).toContain('Renamed title')
    expect(el.textContent).not.toContain('Original title')
    expect(el.textContent).toContain('Pending argument name')
    expect(el.textContent).not.toContain('Server argument')
    expect(el.querySelector('.research-md')?.innerHTML).toContain('after the edit')
  })

  it('keeps index search across a retained same-route refresh and clears on leave', async () => {
    paintHelpers()
    const cleanups = new Set<() => void>()
    const pane: {
      tabId: string
      isCurrent: () => boolean
      registerCleanup: (fn: () => void) => () => void
      [POSITIONS_RETAIN_SURFACE_KEY]?: boolean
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
    const items = [
      { id: 'P1', name: 'Alpha', description: 'one' },
      { id: 'P2', name: 'Beta', description: 'two' },
    ]
    presentPositionsIndex({ owner: pane, host: routeHost, items, generation: 1 })
    const search = routeHost.querySelector<HTMLInputElement>('#prks-position-search')
    expect(search).not.toBeNull()
    search!.value = 'alp'
    search!.dispatchEvent(new Event('input'))
    await nextTick()
    expect(routeHost.textContent).toContain('Alpha')
    expect(routeHost.textContent).not.toContain('Beta')

    pane[POSITIONS_RETAIN_SURFACE_KEY] = true
    const beginRouteCleanups = Array.from(cleanups)
    cleanups.clear()
    beginRouteCleanups.forEach((fn) => fn())
    pane[POSITIONS_RETAIN_SURFACE_KEY] = false
    expect(routeHost.querySelector('[data-prks-positions-index-view]')).not.toBeNull()

    presentPositionsIndex({
      owner: pane,
      host: routeHost,
      items: [...items, { id: 'P3', name: 'Gamma', description: 'three' }],
      generation: 2,
    })
    await nextTick()
    expect(routeHost.querySelector<HTMLInputElement>('#prks-position-search')?.value).toBe('alp')
    expect(routeHost.textContent).toContain('Alpha')
    expect(routeHost.textContent).not.toContain('Beta')

    const leaveCleanups = Array.from(cleanups)
    cleanups.clear()
    leaveCleanups.forEach((fn) => fn())
    expect(routeHost.querySelector('[data-prks-positions-index-view]')).toBeNull()
  })

  it('unmounts a failed retained refresh before the retry view and on later leave', async () => {
    paintHelpers()
    const cleanups = new Set<() => void>()
    const pane: {
      tabId: string
      isCurrent: () => boolean
      registerCleanup: (fn: () => void) => () => void
      [POSITIONS_RETAIN_SURFACE_KEY]?: boolean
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
    presentPositionsIndex({
      owner: pane,
      host: routeHost,
      items: [{ id: 'P1', name: 'Kept', description: 'still here' }],
      generation: 1,
    })
    expect(routeHost.querySelector('[data-prks-positions-index-view]')).not.toBeNull()

    pane[POSITIONS_RETAIN_SURFACE_KEY] = true
    const drained = Array.from(cleanups)
    cleanups.clear()
    drained.forEach((fn) => fn())
    pane[POSITIONS_RETAIN_SURFACE_KEY] = false
    expect(cleanups.size).toBe(1)
    expect(routeHost.textContent).toContain('Kept')

    dismissRouteSurface(pane)
    expect(routeHost.querySelector('[data-prks-positions-index-view]')).toBeNull()
    expect(readRouteSurface(pane)?.mounted).toBe(false)
    contentDiv.innerHTML = '<p><button type="button" id="prks-route-retry">Retry</button></p>'
    expect(contentDiv.querySelector('#prks-route-retry')).not.toBeNull()
    expect(contentDiv.querySelector('[data-prks-positions-index-view]')).toBeNull()

    const leave = Array.from(cleanups)
    cleanups.clear()
    leave.forEach((fn) => fn())
    expect(readRouteSurface(pane)?.mounted).toBe(false)
    expect(document.body.querySelector('[data-prks-positions-index-view]')).toBeNull()
  })

  it('registers bridges and applies host-local early requests', () => {
    paintHelpers()
    const el = host()
    const decoy = host()
    el.setAttribute('data-prks-vue-route-host', 'true')
    decoy.setAttribute('data-prks-vue-route-host', 'true')
    const pane = owner('early')
    ;(el as HTMLElement & { __prksVueRouteRequest?: object }).__prksVueRouteRequest = {
      feature: 'positions',
      owner: pane,
      host: decoy,
      items: [{ id: 'P1', name: 'Early', description: '' }],
      generation: 1,
      shell: true,
    }
    registerPositionsBridge(window)
    expect(window.prksVuePresentRoute).toBeTypeOf('function')
    expect(el.textContent).toContain('Early')
    expect(decoy.textContent).not.toContain('Early')
    expect(readRouteSurface(pane)?.canonicalHash).toBe('#/positions')
  })

  it('unmounts one owner without affecting the other', () => {
    paintHelpers()
    const a = owner('a')
    const b = owner('b')
    const aHost = host()
    const bHost = host()
    presentPositionsIndex({
      owner: a,
      host: aHost,
      items: [{ id: '1', name: 'Alpha', description: '' }],
      generation: 1,
    })
    presentPositionsIndex({
      owner: b,
      host: bHost,
      items: [{ id: '2', name: 'Beta', description: '' }],
      generation: 1,
    })
    dismissRouteSurface(a)
    expect(aHost.querySelector('[data-prks-positions-index-view]')).toBeNull()
    expect(bHost.textContent).toContain('Beta')
  })
})
