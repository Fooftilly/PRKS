import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '../../../../frontend/js/research-links.js'
import { dismissRouteSurface, readRouteSurface, type RouteSurfaceOwner } from '../../route-surface/lifecycle'
import {
  presentResearchGraph,
  registerResearchGraphBridge,
  resetResearchGraphSessionForTests,
} from './session'

afterEach(() => {
  vi.unstubAllGlobals()
  resetResearchGraphSessionForTests()
  document.body.innerHTML = ''
  delete window.prksVuePresentRoute
  delete window.prksVueDismissRoute
  delete window.renderResearchGraph
  delete window.prksReleaseResearchGraph
  delete window.prksIcon
  delete window.prksPageHeaderIconHtml
  delete window.prksRefreshIcons
})

function host(): HTMLElement {
  const el = document.createElement('div')
  document.body.appendChild(el)
  return el
}

function owner(tabId: string): RouteSurfaceOwner & {
  tabId: string
  isCurrent: () => boolean
  lastResolvedRoute: { name: string }
} {
  return {
    tabId,
    isCurrent: () => true,
    lastResolvedRoute: { name: 'research-graph' },
  }
}

describe('Research Graph route bridge', () => {
  it('opens a focused phone route on the map even when the project is beyond the first page of links', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    window.renderResearchGraph = vi.fn(async () => {})
    const target = 'project:RP-42'
    const el = host()
    presentResearchGraph({ owner: owner('project'), host: el, focus: target, attach: {} })
    const graph = el.querySelector('.research-graph')!
    const edges = Array.from({ length: 41 }, (_, i) => ({
      id: String(i), source: i === 40 ? target : 'work:1', target: 'work:2', label: 'Link',
    }))
    graph.dispatchEvent(new CustomEvent('prks-connections', { detail: {
      nodes: [{ id: target, label: 'Project' }, { id: 'work:1', label: 'One' }, { id: 'work:2', label: 'Two' }],
      edges,
    } }))
    await nextTick()
    expect(window.renderResearchGraph).toHaveBeenCalledWith(el, expect.objectContaining({ focus: target }))
    expect(graph.querySelector('.prks-segmented__btn')?.getAttribute('aria-pressed')).toBe('true')
    expect(graph.querySelector('.graph-list-active')).toBeNull()
    const plain = host()
    presentResearchGraph({ owner: owner('plain'), host: plain, attach: {} })
    await nextTick()
    expect(plain.querySelector('.prks-segmented__btn')?.getAttribute('aria-pressed')).toBe('false')
  })

  it('matches words across records, puts exact connections first and resets results on filtering', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    window.renderResearchGraph = vi.fn(async () => {})
    const graph = host()
    presentResearchGraph({ owner: owner('search'), host: graph, chrome: { findId: 'graph-find-side' }, attach: {} })
    const panel = graph.querySelector('[data-prks-role="graph-filters-panel"]')!
    expect(panel.querySelector('[data-graph-filter="projects"]')).not.toBeNull()
    const data = {
      nodes: [
        { id: 'work:1', label: 'Marsh survey' },
        { id: 'argument:2', label: 'Coastal erosion in winter' },
        { id: 'concept:3', label: 'Coastal erosion' },
        { id: 'concept:4', label: 'Straße' },
      ],
      edges: [
        { id: 'a', source: 'argument:2', target: 'work:1', label: 'Source' },
        { id: 'b', source: 'work:1', target: 'concept:3', label: 'Note mention' },
        { id: 'c', source: 'concept:4', target: 'concept:3', label: 'Related' },
      ],
    }
    const publish = (changes = 0) => graph.querySelector('.research-graph')!
      .dispatchEvent(new CustomEvent('prks-connections', { detail: { ...data, changes } }))
    publish()
    await nextTick()
    const list = graph.querySelector<HTMLElement>('.graph-links')!
    const input = graph.querySelector<HTMLInputElement>('#graph-find-side-connections')!
    const find = async (text: string) => {
      input.value = text
      input.dispatchEvent(new Event('input'))
      await nextTick()
    }
    list.scrollTop = 400
    await find('  COASTAL   erosion ')
    expect(list.scrollTop).toBe(0)
    expect(list.querySelector('.graph-links__source')?.textContent).toBe('Marsh survey')
    expect(list.querySelector('[data-graph-open="concept:3"]')?.getAttribute('aria-label')).toContain('Concept')
    await find('STRASSE')
    expect(list.querySelectorAll('.graph-links__row')).toHaveLength(1)
    expect(list.querySelector('.graph-links__source')?.textContent).toBe('Straße')
    await find('winter source survey')
    expect(list.querySelectorAll('.graph-links__row')).toHaveLength(1)
    expect(list.textContent).toContain('Coastal erosion in winter')
    const status = list.querySelector('[role="status"]')!
    await find('missing')
    expect(list.querySelector('[role="status"]')).toBe(status)
    expect(status.textContent).toBe('No matching connections.')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(list.querySelectorAll('.graph-links__row')).toHaveLength(3)
    expect(document.activeElement).toBe(input)
    publish(1)
    await nextTick()
    expect(graph.querySelector('.graph-filter-count')?.textContent).toBe('1')
    publish(0)
    await nextTick()
    expect(graph.querySelector('.graph-filter-count')).toBeNull()
  })

  it('moves focus to the first additional connection and restarts the page after a new search', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    window.renderResearchGraph = vi.fn(async () => {})
    const graph = host()
    presentResearchGraph({ owner: owner('more'), host: graph, attach: {} })
    graph.querySelector('.research-graph')!.dispatchEvent(new CustomEvent('prks-connections', { detail: {
      nodes: [{ id: 'work:1', label: 'Survey' }, { id: 'concept:2', label: 'Estuary' }],
      edges: Array.from({ length: 41 }, (_, i) => ({ id: String(i), source: 'work:1', target: 'concept:2', label: 'Note mention' })),
    } }))
    await nextTick()
    expect(graph.querySelectorAll('.graph-links__row')).toHaveLength(40)
    graph.querySelector<HTMLButtonElement>('.graph-links__more')!.click()
    await nextTick()
    expect(document.activeElement).toBe(graph.querySelectorAll('.graph-links__source')[40])
    const input = graph.querySelector<HTMLInputElement>('.prks-name-filter input')!
    input.value = 'Survey'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    expect(graph.querySelectorAll('.graph-links__row')).toHaveLength(40)
    expect(graph.querySelector('.graph-links__count')?.textContent).toContain('40 of 41')
  })

  it('paints each owner and asks the coordinator to mount that owner only', async () => {
    const mounts: object[] = []
    window.renderResearchGraph = vi.fn(async (_container, options) => {
      mounts.push(options?.ctx as object)
    })
    window.prksIcon = () => '<i></i>'
    window.prksPageHeaderIconHtml = () => '<i data-lucide="share-2"></i>'
    const main = owner('main')
    const secondary = owner('side')
    const mainHost = host()
    const secondaryHost = host()
    presentResearchGraph({
      owner: main,
      host: mainHost,
      generation: 4,
      shell: true,
      focus: 'concept:C-1',
      includePeople: false,
      chrome: { findId: 'find-main' },
      attach: { focus: 'concept:C-1' },
    })
    presentResearchGraph({
      owner: secondary,
      host: secondaryHost,
      generation: 2,
      shell: false,
      focus: 'person:P-1',
      includePeople: true,
      attach: { focus: 'person:P-1' },
    })
    await nextTick()
    expect(mainHost.querySelector('.prks-page-title')?.textContent).toContain('Research Graph')
    expect(mainHost.querySelector('[data-prks-role="graph-canvas"]')).not.toBeNull()
    expect(mainHost.querySelector('[data-prks-role="graph-fit"]')?.textContent).toBe('Fit')
    expect(mainHost.querySelector<HTMLInputElement>('#find-main')).not.toBeNull()
    expect(mainHost.querySelector<HTMLInputElement>('[data-graph-filter="people"]')?.checked).toBe(false)
    expect(secondaryHost.querySelector<HTMLInputElement>('[data-graph-filter="people"]')?.checked).toBe(true)
    expect(secondaryHost.querySelector('#find-main')).toBeNull()
    expect(mounts).toEqual([main, secondary])
    const graph = mainHost.querySelector('.research-graph')!
    const other = secondaryHost.querySelector('.research-graph')!
    other.querySelectorAll<HTMLButtonElement>('.prks-segmented__btn')[1].click()
    const findResults = graph.querySelector<HTMLElement>('[data-prks-role="graph-find-results"]')!
    findResults.hidden = false
    graph.dispatchEvent(new CustomEvent('prks-connections', { detail: {
      nodes: [{ id: 'work:1', label: 'A book' }, { id: 'person:1', label: 'An author' }],
      edges: [{ id: 'author', source: 'work:1', target: 'person:1', label: 'Author' }],
    } }))
    graph.querySelectorAll<HTMLButtonElement>('.prks-segmented__btn')[1].click()
    await nextTick()
    expect(graph.querySelector('[data-graph-open="work:1"]')?.textContent).toBe('A book')
    expect(findResults.style.display).toBe('none')
    expect(other.querySelector('[data-graph-open="work:1"]')).toBeNull()
    expect(other.querySelector('input[type="search"]:not([data-prks-role])')).not.toBeNull()
    const search = graph.querySelector<HTMLInputElement>('input[type="search"]:not([data-prks-role])')!
    search.value = 'unrelated'
    search.dispatchEvent(new Event('input'))
    await nextTick()
    expect(graph.querySelector('[data-graph-open]')).toBeNull()
    expect(readRouteSurface(main)).toMatchObject({
      name: 'research-graph',
      ownsMainShell: true,
      generation: 4,
    })
    expect(readRouteSurface(secondary)?.ownsMainShell).toBe(false)
    expect(window.renderResearchGraph).toHaveBeenCalledTimes(2)
    const first = vi.mocked(window.renderResearchGraph).mock.calls[0]?.[1]
    expect(first?.adoptShell).toBe(true)
    expect(first?.ctx).toBe(main)
  })

  it('shows Graph UI unavailable in the graph body when the renderer is missing', async () => {
    const alerts: string[] = []
    window.alert = (message?: string) => {
      alerts.push(String(message ?? ''))
    }
    const pane = owner('main')
    const el = host()
    presentResearchGraph({ owner: pane, host: el, generation: 1, attach: {} })
    await nextTick()
    const body = el.querySelector('[data-prks-role="graph-body"]')
    expect(body?.textContent).toContain('Graph UI unavailable.')
    expect(body?.querySelector('[data-prks-role="graph-canvas"]')).toBeNull()
    expect(alerts).toEqual([])
  })

  it('shows the start of a graph without records, and a graph that cannot be read, in place of the tools', async () => {
    window.renderResearchGraph = vi.fn(async () => undefined)
    window.prksCreateConceptFlow = vi.fn()
    const el = host()
    const pane = Object.assign(owner('main'), { tabId: 'pane-2', generation: 7, isCurrent: (generation: number) => generation === 7 })
    presentResearchGraph({ owner: pane, host: el, generation: 1, attach: {} })
    await nextTick()
    const graph = el.querySelector<HTMLElement>('[data-prks-research-graph]')!
    const tools = graph.querySelector<HTMLElement>('.research-graph__toolbar')!
    const publish = async (type: string, detail: object | null) => {
      graph.dispatchEvent(new CustomEvent(type, { detail }))
      await nextTick()
    }
    await publish('prks-connections', { changes: 0, total: 0, nodes: [], edges: [] })
    expect(graph.querySelector('[data-prks-role="graph-empty"] h2')?.textContent).toBe('Your ideas will meet here')
    expect(tools.style.display).toBe('none')
    graph.querySelector<HTMLButtonElement>('[data-prks-role="graph-empty"] button')!.click()
    // The new Concept opens in this pane, and only while the graph is still its page.
    expect(window.prksCreateConceptFlow).toHaveBeenCalledWith(undefined, expect.objectContaining({ tabId: 'pane-2', generation: 7, isCurrent: expect.any(Function) }))

    await publish('prks-connections', null)
    await publish('prks-graph-failure', { kind: 'offline', message: 'Research Graph not available offline' })
    expect(graph.querySelector('[data-prks-role="offline-unavailable"]')?.textContent).toContain('Research Graph not available offline')
    await publish('prks-graph-failure', { kind: 'too-large', message: 'This graph is too large.' })
    expect(graph.querySelector('[data-prks-page-state]')).toBeNull()
    expect(graph.textContent).toContain('This graph is too large.')

    await publish('prks-connections', { changes: 1, total: 4, nodes: [], edges: [] })
    expect(tools.style.display).toBe('')
    expect(graph.textContent).not.toContain('This graph is too large.')
  })

  it('does not mount a stale generation over the current owner', async () => {
    window.renderResearchGraph = vi.fn(async () => undefined)
    const pane = owner('main')
    const el = host()
    presentResearchGraph({ owner: pane, host: el, generation: 3, focus: '', attach: {} })
    presentResearchGraph({ owner: pane, host: el, generation: 2, focus: 'concept:C-1', attach: {} })
    await nextTick()
    expect(window.renderResearchGraph).toHaveBeenCalledTimes(1)
    expect(readRouteSurface(pane)?.generation).toBe(3)
  })

  it('releases only the unmounted owner', async () => {
    const released: object[] = []
    window.renderResearchGraph = vi.fn(async () => undefined)
    window.prksReleaseResearchGraph = (ctx) => {
      released.push(ctx)
    }
    const main = owner('main')
    const secondary = owner('side')
    const mainHost = host()
    const secondaryHost = host()
    presentResearchGraph({ owner: main, host: mainHost, generation: 1, attach: {} })
    presentResearchGraph({ owner: secondary, host: secondaryHost, generation: 1, shell: false, attach: {} })
    dismissRouteSurface(main)
    await nextTick()
    expect(released).toEqual([main])
    expect(mainHost.querySelector('[data-prks-research-graph]')).toBeNull()
    expect(secondaryHost.querySelector('[data-prks-role="graph-canvas"]')).not.toBeNull()
  })

  it('registers the bridge and paints the host that stored the request', () => {
    window.renderResearchGraph = vi.fn(async () => undefined)
    const el = host()
    const decoy = host()
    el.setAttribute('data-prks-vue-route-host', 'true')
    decoy.setAttribute('data-prks-vue-route-host', 'true')
    const pane = owner('main')
    ;(el as HTMLElement & { __prksVueRouteRequest?: object }).__prksVueRouteRequest = {
      feature: 'research-graph',
      owner: pane,
      host: decoy,
      generation: 1,
      shell: true,
      focus: '',
      includePeople: false,
      attach: {},
    }
    registerResearchGraphBridge(window)
    expect(window.prksVuePresentRoute).toBeTypeOf('function')
    expect((el as HTMLElement & { __prksVueRouteRequest?: unknown }).__prksVueRouteRequest).toBeUndefined()
    expect(el.querySelector('[data-prks-research-graph]')).not.toBeNull()
    expect(decoy.querySelector('[data-prks-research-graph]')).toBeNull()
    expect(window.renderResearchGraph).toHaveBeenCalledTimes(1)
  })

  it('refreshes header and legend icons on the painted graph after the markup is written', async () => {
    const refreshed: ParentNode[] = []
    window.prksRefreshIcons = (root) => {
      if (root) refreshed.push(root)
    }
    window.prksIcon = (name) => `<i data-lucide="${name}"></i>`
    window.prksPageHeaderIconHtml = () => '<i data-lucide="share-2"></i>'
    window.renderResearchGraph = vi.fn(async () => undefined)
    const tab = document.createElement('div')
    tab.className = 'prks-tab-root'
    document.body.appendChild(tab)
    const el = document.createElement('div')
    tab.appendChild(el)
    const pane = owner('main')
    presentResearchGraph({ owner: pane, host: el, generation: 1, attach: {} })
    await nextTick()
    const graph = el.querySelector<HTMLElement>('[data-prks-research-graph]')
    const body = graph?.querySelector<HTMLElement>('[data-prks-role="graph-body"]')
    const stage = body?.querySelector('.research-graph__stage')
    expect(el.getAttribute('data-prks-vue-route-host')).toBe('true')
    expect(el.parentElement).toBe(tab)
    expect(graph).not.toBeNull()
    expect(body).not.toBeNull()
    expect(stage).not.toBeNull()
    expect(graph?.parentElement).toBe(el)
    expect(refreshed).toContain(graph)
    const painted = refreshed.find((node) => node === graph)
    expect(painted?.querySelector('.prks-page-title [data-lucide="share-2"]')).not.toBeNull()
    expect(painted?.querySelector('[data-prks-role="graph-legend-panel"] [data-lucide="network"]')).not.toBeNull()
    expect(painted?.querySelector('[data-prks-role="graph-legend-panel"] [data-lucide="user"]')).not.toBeNull()
  })
})
