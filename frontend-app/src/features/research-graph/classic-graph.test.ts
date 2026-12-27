import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import cytoscapeSource from '../../../../frontend/vendor/cytoscape/cytoscape.min.js?raw'
import ownerResourceSource from '../../../../frontend/js/owner-resource.js?raw'
import researchGraphSource from '../../../../frontend/js/components/research-graph.js?raw'
import graphLayoutSource from '../../../../frontend/js/research-graph-layout.js?raw'
import researchLinksSource from '../../../../frontend/js/research-links.js?raw'
import tabContextSource from '../../../../frontend/js/tab-context.js?raw'
import { nextTick } from 'vue'
import { dismissRouteSurface, type RouteSurfaceOwner } from '../../route-surface/lifecycle'
import { presentResearchGraph, resetResearchGraphSessionForTests } from './session'

type Drawn = {
  hasClass: (name: string) => boolean
  style: (name: string) => string
  emit: (event: string) => void
  length: number
  position: (place?: Place) => Place
  data: (name: string) => unknown
}
type Place = { x: number; y: number }
type Map = { destroyed: () => boolean; getElementById: (id: string) => Drawn; fit: () => void }
type Ctx = RouteSurfaceOwner & { root: HTMLElement; generation: number; beginRoute: (route: object) => number }

const page = window as unknown as {
  eval: (code: string) => void
  cytoscape: (options: object) => Map
  prksMountTabContext: (tabId: string, host: HTMLElement) => void
  prksGetTabContext: (tabId: string) => Ctx
  prksDestroyAllTabContexts: () => void
  prksGetResearchGraphDebug: (tabId: string) => { cy: Map } | null
}

const chrome = { findId: 'find', resultsId: 'results', filtersPanelId: 'filters', legendPanelId: 'legend' }
const snapshot = {
  nodes: [
    { id: 'concept:C1', type: 'concept', entity_id: 'C1', label: 'Care' },
    { id: 'concept:C2', type: 'concept', entity_id: 'C2', label: 'Dread' },
    { id: 'work:W1', type: 'work', entity_id: 'W1', label: 'Being and Time' },
  ],
  edges: [{ id: 'e1', type: 'concept_parent', source: 'concept:C1', target: 'concept:C2' }],
  meta: { people_included: false, derived_note_edges_available: true },
}
let ctx: Ctx
const load = vi.fn<(people: boolean, signal?: AbortSignal) => Promise<unknown>>()
const refreshPanel = vi.fn()

beforeAll(() => {
  for (const source of [cytoscapeSource, researchLinksSource, ownerResourceSource, tabContextSource, graphLayoutSource, researchGraphSource]) page.eval(source)
})

const settled = () => new Promise((resolve) => setTimeout(resolve))

async function openGraph(data: object = snapshot, focus = '') {
  load.mockResolvedValue({ snapshot: data, source: 'server', cachedAt: null })
  presentResearchGraph({ owner: ctx, host: ctx.root, generation: ctx.generation, chrome, focus, attach: {
    focus, routeGen: ctx.generation, stale: () => false, loadSnapshot: load,
  } })
  await settled()
  return page.prksGetResearchGraphDebug('main')!.cy
}

const role = (name: string) => ctx.root.querySelector<HTMLElement>(`[data-prks-role="${name}"]`)!
const filter = (name: string) => ctx.root.querySelector<HTMLInputElement>(`[data-graph-filter="${name}"]`)!

beforeEach(() => {
  document.body.innerHTML = '<main></main><aside id="panel-content"><div id="prks-graph-inspector"></div></aside>'
  page.prksMountTabContext('main', document.querySelector('main')!)
  ctx = page.prksGetTabContext('main')
  ctx.beginRoute({ name: 'research-graph', params: {} })
  load.mockReset()
  refreshPanel.mockClear()
  const draw = page.cytoscape
  vi.stubGlobal('cytoscape', (options: object) => draw({ ...options, container: undefined, headless: true, styleEnabled: true }))
  localStorage.clear()
  vi.stubGlobal('prksBrowserScope', { current: () => ({ key: 'i.l.u' }) })
  vi.stubGlobal('prksScopeRemovalGeneration', () => 0)
  vi.stubGlobal('prksGetFocusedTabContext', () => ctx)
  vi.stubGlobal('prksRefreshFocusedRightPanelVisibility', refreshPanel)
})

afterEach(() => {
  resetResearchGraphSessionForTests()
  page.prksDestroyAllTabContexts()
  vi.unstubAllGlobals()
})

describe('the Filters and Legend panels', () => {
  const panels = ['filters', 'legend'] as const
  const state = () => panels.map((name) => {
    const toggle = role(`graph-${name}-toggle`)
    const panel = document.getElementById(toggle.getAttribute('aria-controls')!)!
    expect(toggle.getAttribute('aria-expanded')).toBe(String(!panel.hidden))
    return panel.hidden ? 'closed' : 'open'
  })

  it('open one at a time and close on a second press', async () => {
    await openGraph()
    expect(state()).toEqual(['closed', 'closed'])
    role('graph-filters-toggle').click()
    expect(state()).toEqual(['open', 'closed'])
    role('graph-legend-toggle').click()
    expect(state()).toEqual(['closed', 'open'])
    role('graph-legend-toggle').click()
    expect(state()).toEqual(['closed', 'closed'])
  })

  it.each(panels)('%s closes on Escape and gives its button the focus', async (name) => {
    await openGraph()
    const outside = vi.fn()
    ctx.root.addEventListener('keydown', outside)
    role(`graph-${name}-toggle`).click()
    const escape = () => new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
    role(`graph-${name}-panel`).dispatchEvent(escape())
    expect(state()).toEqual(['closed', 'closed'])
    expect(document.activeElement).toBe(role(`graph-${name}-toggle`))
    expect(outside).not.toHaveBeenCalled()
    role(`graph-${name}-toggle`).dispatchEvent(escape())
    expect(outside).toHaveBeenCalledOnce()
  })
})

describe('the map', () => {
  const places = (map: Map) => snapshot.nodes.map(({ id }) => ({ ...map.getElementById(id).position() }))
  const drag = (map: Map, id: string, place: Place) => {
    map.getElementById(id).position(place)
    map.getElementById(id).emit('dragfree')
  }

  it('keeps a record where a person puts it, until Reset layout gives the same arrangement again', async () => {
    let map = await openGraph()
    const first = places(map)
    expect(new Set(first.map(({ x, y }) => `${x} ${y}`)).size).toBe(3)
    drag(map, 'concept:C1', { x: 900, y: -40 })

    map = await reopen()
    expect(places(map)).toEqual([{ x: 900, y: -40 }, first[1], first[2]])
    role('graph-reset').click()
    expect(places(map)).toEqual(first)
    expect(places(await reopen())).toEqual(first)
  })

  it('arranges a hierarchy, with places of its own', async () => {
    let map = await openGraph()
    drag(map, 'concept:C1', { x: 900, y: -40 })
    expect(role('graph-layout').getAttribute('aria-pressed')).toBe('false')
    role('graph-layout').click()
    const [child, parent] = places(map)
    expect([parent.x, parent.y < child.y]).toEqual([child.x, true])

    map = await reopen()
    expect(role('graph-layout').getAttribute('aria-pressed')).toBe('true')
    expect(places(map)[0]).toEqual(child)
    role('graph-layout').click()
    expect(places(map)[0]).toEqual({ x: 900, y: -40 })
  })

  it('puts the records without a relationship in one block, which goes with them', async () => {
    let map = await openGraph()
    const block = () => map.getElementById('graph-loose')
    expect(block().data('ids')).toEqual(['work:W1'])
    expect(block().data('label')).toBe('Without relationships · 1')
    filter('works').click()
    expect(block().style('display')).toBe('none')
    filter('works').click()
    expect(block().style('display')).toBe('element')
    map = await reopen('', { ...snapshot, nodes: snapshot.nodes.slice(0, 2) })
    expect(block().length).toBe(0)
  })

  it('lets a record that a person drags out leave the block, now and after a reload, and return', async () => {
    let map = await openGraph({ ...snapshot, nodes: [...snapshot.nodes, { id: 'position:P9', type: 'position', label: 'Alone' }] })
    const block = () => map.getElementById('graph-loose')
    const home = { ...map.getElementById('work:W1').position() }
    drag(map, 'work:W1', { x: home.x + 900, y: home.y + 400 })
    expect([block().data('ids'), block().data('label')]).toEqual([['position:P9'], 'Without relationships · 1'])
    drag(map, 'position:P9', { x: home.x + 900, y: home.y + 600 })
    expect(block().length).toBe(0)
    map = await reopen()
    expect(block().length).toBe(0)
    drag(map, 'work:W1', home)
    expect(block().data('ids')).toEqual(['work:W1'])
  })

  it('counts only the records of the block that the filters show', async () => {
    const map = await openGraph({ ...snapshot, nodes: [...snapshot.nodes, { id: 'position:P9', type: 'position', label: 'Alone' }] })
    const label = () => map.getElementById('graph-loose').data('label')
    expect(label()).toBe('Without relationships · 2')
    filter('works').click()
    expect(label()).toBe('Without relationships · 1')
  })

  it('writes the full name of the chosen record and the meaning of each of its relationships', async () => {
    const longName = 'The regress argument for basic beliefs, and why a chain of reasons that never ends cannot give any of them support'
    const target = { source: 'argument:A1', target: 'position:P1' }
    const verdicts = ['supports', 'opposes', 'qualifies', 'holds']
    const map = await openGraph({
      ...snapshot,
      nodes: [
        { id: 'argument:A1', type: 'argument', label: longName },
        { id: 'position:P1', type: 'position', label: 'Foundationalism' },
        ...snapshot.nodes,
      ],
      edges: [
        ...verdicts.map((id) => ({ id, type: 'argument_position', ...target, verdict_id: id, verdict_label: `${id}!` })),
        ...snapshot.edges,
      ],
    })
    const looks = verdicts.map((id) => ['line-style', 'target-arrow-shape'].map((name) => map.getElementById(id).style(name)).join(' '))
    expect(new Set(looks).size).toBe(4)

    expect(map.getElementById('argument:A1').style('label')).toMatch(/^The regress argument.+…$/)
    map.getElementById('argument:A1').emit('tap')
    expect(map.getElementById('argument:A1').style('label')).toBe(longName)
    expect([...verdicts, 'e1'].map((id) => map.getElementById(id).style('label'))).toEqual([...verdicts.map((id) => `${id}!`), ''])
    // Parallel labels stand on lines of their own.
    expect(new Set(verdicts.map((id) => map.getElementById(id).style('text-margin-y'))).size).toBe(4)
  })

  it('shows every verdict line in the legend', async () => {
    await openGraph()
    const lines = [...role('graph-legend-panel').querySelectorAll('li:has(.research-graph__edge)')]
    expect(lines.slice(0, 4).map((line) => line.textContent?.trim())).toEqual(['Supports', 'Opposes', 'Qualifies', 'Holds'])
    const drawings = lines.slice(0, 4).map((line) => [...line.querySelectorAll('path')].map((path) => path.getAttribute('d')).join())
    expect(new Set(drawings).size).toBe(4)
  })

  it('hides the records that a filter turns off', async () => {
    const map = await openGraph()
    filter('concepts').click()
    const shown = (id: string) => map.getElementById(id).style('display')
    expect([shown('concept:C1'), shown('e1'), shown('work:W1')]).toEqual(['none', 'none', 'element'])
    filter('concepts').click()
    expect(shown('concept:C1')).toBe('element')
  })

  const shown = (map: Map, id: string) => map.getElementById(id).style('display')
  async function reopen(focus = '', data: object = snapshot) {
    dismissRouteSurface(ctx)
    ctx.beginRoute({ name: 'concepts', params: {} })
    ctx.beginRoute({ name: 'research-graph', params: {} })
    return openGraph(data, focus)
  }

  it('has the filters of the tab again after another page, until they are reset', async () => {
    await openGraph()
    expect(role('graph-filters-reset')).toBeNull()
    filter('works').click()
    filter('mentions').click()

    let map = await reopen()
    expect([filter('works').checked, filter('mentions').checked, filter('concepts').checked]).toEqual([false, false, true])
    expect([shown(map, 'work:W1'), shown(map, 'concept:C1')]).toEqual(['none', 'element'])
    await nextTick()
    role('graph-filters-reset').click()
    await nextTick()
    expect([filter('works').checked, shown(map, 'work:W1'), role('graph-filters-reset')]).toEqual([true, 'element', null])
    expect(document.activeElement).toBe(role('graph-filters-toggle'))

    map = await reopen()
    expect([filter('works').checked, shown(map, 'work:W1')]).toEqual([true, 'element'])
  })

  it('resets the other filters when the map without people cannot be read', async () => {
    await openGraph()
    filter('people').click()
    await settled()
    const map = page.prksGetResearchGraphDebug('main')!.cy
    filter('concepts').click()
    expect(shown(map, 'concept:C1')).toBe('none')
    await nextTick()
    load.mockRejectedValueOnce(new Error('offline'))
    role('graph-filters-reset').click()
    await settled()
    expect([filter('people').checked, filter('concepts').checked, shown(map, 'concept:C1')]).toEqual([true, true, 'element'])
  })

  it('resets a People choice that is still being read', async () => {
    await openGraph()
    filter('works').click()
    let answer: (value: unknown) => void = () => {}
    load.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    filter('people').click()
    await nextTick()
    role('graph-filters-reset').click()
    answer({ snapshot, source: 'server', cachedAt: null })
    await settled()
    expect([filter('people').checked, filter('works').checked]).toEqual([false, true])
    await reopen()
    expect(filter('people').checked).toBe(false)
  })

  it('shows a focused record of a kind that is filtered out', async () => {
    await openGraph()
    filter('works').click()
    const map = await reopen('work:W1')
    expect([filter('works').checked, shown(map, 'work:W1')]).toEqual([true, 'element'])
    await reopen()
    expect(filter('works').checked).toBe(false)
  })

  it('opens without the people it showed earlier when they cannot be read', async () => {
    await openGraph()
    filter('people').click()
    await settled()
    load.mockReset()
    load.mockRejectedValueOnce(new Error('offline'))
    await reopen()
    await settled()
    expect(load.mock.calls.map(([people]) => people)).toEqual([true, false])
    expect([filter('people').checked, role('graph-status').hidden]).toEqual([false, false])
  })

  it('keeps the chosen record and its neighbours clear until the choice is cleared', async () => {
    const map = await openGraph()
    const dimmed = () => snapshot.nodes.filter((node) => map.getElementById(node.id).hasClass('graph-dim')).map((node) => node.id)
    map.getElementById('concept:C1').emit('tap')
    expect(dimmed()).toEqual(['work:W1'])
    expect(document.querySelector('aside .card-title')?.textContent).toBe('Care')
    expect(refreshPanel).toHaveBeenCalled()
    refreshPanel.mockClear()
    document.querySelector<HTMLElement>('aside [data-graph-clear-selection]')!.click()
    expect(dimmed()).toEqual([])
    expect(document.querySelector('aside .card-title')).toBeNull()
    expect(refreshPanel).toHaveBeenCalled()
  })

  it('chooses the record that Find names', async () => {
    const map = await openGraph()
    const find = document.getElementById('find') as HTMLInputElement
    find.value = 'dre'
    find.dispatchEvent(new Event('input', { bubbles: true }))
    expect(find.getAttribute('aria-expanded')).toBe('true')
    const results = document.getElementById(find.getAttribute('aria-controls')!)!
    expect(document.getElementById(find.getAttribute('aria-activedescendant')!)?.textContent).toContain('Dread')
    results.querySelector<HTMLElement>('[role="option"]')!.click()
    expect(map.getElementById('concept:C2').hasClass('graph-node--selected')).toBe(true)
    expect(results.hidden).toBe(true)
  })

  it('is released when the pane leaves the page', async () => {
    const map = await openGraph()
    dismissRouteSurface(ctx)
    expect(map.destroyed()).toBe(true)
    expect(page.prksGetResearchGraphDebug('main')).toBeNull()
  })

  it('says so when links from notes are missing', async () => {
    await openGraph()
    expect(role('graph-derived-off').hidden).toBe(true)
    await openGraph({ ...snapshot, meta: { ...snapshot.meta, derived_note_edges_available: false } })
    expect(role('graph-derived-off').hidden).toBe(false)
  })

  it('stays as it is when people cannot be loaded, also for the next reload', async () => {
    await openGraph()
    load.mockRejectedValueOnce(new Error('offline'))
    filter('people').click()
    await settled()
    expect(filter('people').checked).toBe(false)
    expect(role('graph-status').hidden).toBe(false)
    expect(load).toHaveBeenLastCalledWith(true, null)
    ;(window as unknown as { reloadGraph: () => void }).reloadGraph()
    await settled()
    expect(load).toHaveBeenLastCalledWith(false, null)
    expect(role('graph-status').hidden).toBe(true)
  })
})
