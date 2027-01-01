import { describe, expect, it } from 'vitest'
import { applyWorkspaceCommand, preflightCloseTab, preflightHideLeaf, preflightMakeMain, preflightSetMode } from './commands'
import { DEFAULT_NESTED_SPLIT_RATIO, MAX_SECONDARY_LEAVES } from './constants'
import { hiddenSecondaryTabIds, logicalTabRole, parkedTabIds, visibleTabIds } from './derive'
import { validateWorkspace } from './invariants'
import { workspaceSnapshot } from './snapshot'
import {
  collectLeafTabIds,
  collectSplitIds,
  containsTab,
  findLeafByTabId,
  findNodeById,
  findSiblingLeafTabId,
  isLeaf,
  isSplit,
  makeLeaf,
  makeSplit,
  moveLeafRelativeToTarget,
  normalizeTree,
  removeLeaf,
  replaceTabId,
  setSplitRatio,
  splitLeaf,
  validateTree,
  type SplitIdFactory,
} from './tree'
import {
  planActivate,
  planCloseTab,
  planReopenPanes,
  planReopenTabs,
  planFocus,
  planHideLeaf,
  planMainSplitRatio,
  planMakeMain,
  planMovePane,
  planNestedSplitRatio,
  planReorder,
  planSetMode,
  planSplitLeaf,
  planTabHistory,
  repairWorkspaceState,
} from './transitions'
import { asSplitId, asTabId, type WorkspacePaneNode, type WorkspaceState, type WorkspaceTab } from './types'

const wide = { narrowFallback: false }
const narrow = { narrowFallback: true }

function ids(): SplitIdFactory {
  let n = 0
  return () => asSplitId('split-' + ++n)
}

function tab(id: string, route = '#/works/' + id): WorkspaceTab {
  return {
    id: asTabId(id),
    route,
    title: id,
    icon: 'file',
    history: [route],
    historyIndex: 0,
  }
}

function state(partial: Partial<WorkspaceState> & Pick<WorkspaceState, 'tabs'>): WorkspaceState {
  return {
    version: 1,
    mode: 'stacked',
    mainTabId: partial.tabs[0] ? partial.tabs[0].id : null,
    focusedTabId: partial.tabs[0] ? partial.tabs[0].id : null,
    secondaryTree: null,
    mainSplitRatio: 0.58,
    ...partial,
  }
}

function freezeDeep(value: unknown): void {
  if (!value || typeof value !== 'object') return
  Object.freeze(value)
  for (const child of Object.values(value as Record<string, unknown>)) freezeDeep(child)
}

function json(value: unknown): string {
  return JSON.stringify(value)
}

describe('secondary tree', () => {
  it('keeps a single secondary as a bare leaf', () => {
    const leaf = makeLeaf('tab-2')
    expect(leaf).toEqual({ type: 'leaf', tabId: 'tab-2' })
    expect(validateTree(leaf).ok).toBe(true)
    expect(validateTree(null).ok).toBe(true)
    expect(collectLeafTabIds(leaf)).toEqual(['tab-2'])
  })

  it('splits, nests, and shares untouched subtrees', () => {
    const next = ids()
    const right = makeSplit('top-bottom', makeLeaf('tab-3'), makeLeaf('tab-4'), 0.25, next())
    const root = makeSplit('left-right', makeLeaf('tab-2'), right, 0.5, next())
    freezeDeep(root)
    const moved = moveLeafRelativeToTarget(root, 'tab-4', 'tab-2', { axis: 'top-bottom', placement: 'first' }, next)
    expect(collectLeafTabIds(moved)).toEqual(['tab-4', 'tab-2', 'tab-3'])
    expect(json(root)).toBe(json(JSON.parse(json(root))))
    expect(validateTree(moved).ok).toBe(true)
  })

  it('collapses a deep split when a leaf is removed', () => {
    const next = ids()
    const inner = makeSplit('left-right', makeLeaf('tab-2'), makeLeaf('tab-3'), 0.4, next())
    const root = makeSplit('top-bottom', inner, makeSplit('left-right', makeLeaf('tab-4'), makeLeaf('tab-5'), 0.6, next()), 0.5, next())
    const right = root.second
    const after = normalizeTree(removeLeaf(root, 'tab-2'))
    expect(after).toMatchObject({
      type: 'split',
      axis: 'top-bottom',
      first: { type: 'leaf', tabId: 'tab-3' },
    })
    expect(after && after.type === 'split' ? after.second : null).toBe(right)
    const flat = normalizeTree(removeLeaf(normalizeTree(removeLeaf(after, 'tab-4')), 'tab-5'))
    expect(flat).toEqual({ type: 'leaf', tabId: 'tab-3' })
    expect(normalizeTree(removeLeaf(flat, 'tab-3'))).toBeNull()
  })

  it('rejects duplicate leaves, duplicate split ids, and bad ratios', () => {
    const badLeaf = makeSplit('left-right', makeLeaf('tab-2'), makeLeaf('tab-2'), 0.5, asSplitId('split-1'))
    expect(validateTree(badLeaf).ok).toBe(false)
    const badId = {
      type: 'split' as const,
      id: asSplitId('split-1'),
      axis: 'left-right' as const,
      ratio: 0.5,
      first: makeSplit('left-right', makeLeaf('tab-2'), makeLeaf('tab-3'), 0.5, asSplitId('split-1')),
      second: makeLeaf('tab-4'),
    }
    expect(validateTree(badId).errors.some((error) => error.includes('duplicate split id'))).toBe(true)
    const badRatio = makeSplit('nope', makeLeaf('tab-2'), makeLeaf('tab-3'), 4, asSplitId('split-9'))
    expect(badRatio.axis).toBe('left-right')
    expect(badRatio.ratio).toBe(1)
    expect(validateTree({ ...badRatio, ratio: 2 }).ok).toBe(false)
  })

  it('does not mutate inputs when splitting or replacing', () => {
    const next = ids()
    const original = makeLeaf('tab-2')
    freezeDeep(original)
    const split = splitLeaf(original, 'tab-2', { newTabId: 'tab-3', axis: 'top-bottom', placement: 'first' }, next)
    expect(original).toEqual({ type: 'leaf', tabId: 'tab-2' })
    expect(collectLeafTabIds(split)).toEqual(['tab-3', 'tab-2'])
    const swapped = replaceTabId(split, 'tab-3', 'tab-9')
    expect(collectLeafTabIds(split)).toEqual(['tab-3', 'tab-2'])
    expect(collectLeafTabIds(swapped)).toEqual(['tab-9', 'tab-2'])
    expect(splitLeaf(original, 'missing', { newTabId: 'tab-3' }, next)).toBe(original)
  })

  it('picks the closest surviving sibling', () => {
    const next = ids()
    const tree = makeSplit(
      'left-right',
      makeLeaf('tab-2'),
      makeSplit('top-bottom', makeLeaf('tab-3'), makeLeaf('tab-4'), 0.5, next()),
      0.5,
      next(),
    )
    expect(findSiblingLeafTabId(tree, 'tab-2')).toBe('tab-3')
    expect(findSiblingLeafTabId(tree, 'tab-3')).toBe('tab-4')
    expect(findSiblingLeafTabId(makeLeaf('tab-2'), 'tab-2')).toBeNull()
    const leftNested = makeSplit(
      'left-right',
      makeSplit('top-bottom', makeLeaf('tab-3'), makeLeaf('tab-4'), 0.5, next()),
      makeLeaf('tab-2'),
      0.5,
      next(),
    )
    expect(findSiblingLeafTabId(leftNested, 'tab-2')).toBe('tab-3')
    expect(findSiblingLeafTabId(leftNested, 'tab-3')).toBe('tab-4')
  })

  it('recognizes only complete leaves and splits', () => {
    const leaf = makeLeaf('tab-2')
    const fakeLeaf = Object.assign(() => undefined, { type: 'leaf', tabId: 'tab-2' })
    for (const node of [null, 'leaf', fakeLeaf, { type: 'leaf', tabId: '' }, { type: 'split', tabId: 'tab-2' }]) {
      expect(isLeaf(node)).toBe(false)
    }
    expect(isLeaf(leaf)).toBe(true)
    const fakeSplit = Object.assign(() => undefined, { type: 'split', id: 's', first: leaf, second: leaf })
    for (const node of [
      null,
      'split',
      fakeSplit,
      { type: 'leaf', id: 's', first: leaf, second: leaf },
      { type: 'split', id: '', first: leaf, second: leaf },
      { type: 'split', id: 's', first: null, second: leaf },
      { type: 'split', id: 's', first: leaf, second: null },
    ]) {
      expect(isSplit(node)).toBe(false)
    }
    expect(isSplit({ type: 'split', id: 's', first: leaf, second: leaf })).toBe(true)
    expect(collectLeafTabIds({ type: 'split', id: '', first: leaf, second: makeLeaf('tab-3') })).toEqual([])
    expect(containsTab(leaf, null)).toBe(false)
    expect(makeSplit('top-bottom', leaf, makeLeaf('tab-3'), null, 'split-1').ratio).toBe(DEFAULT_NESTED_SPLIT_RATIO)
  })

  it('finds leaves and splits anywhere in the tree', () => {
    const inner = makeSplit('top-bottom', makeLeaf('tab-3'), makeLeaf('tab-4'), 0.5, asSplitId('inner'))
    const left = makeSplit('top-bottom', makeLeaf('tab-5'), makeLeaf('tab-6'), 0.5, asSplitId('left'))
    const tree = makeSplit('left-right', left, inner, 0.5, asSplitId('root'))
    expect(collectSplitIds(tree)).toEqual(['root', 'left', 'inner'])
    expect(collectSplitIds(makeLeaf('tab-2'))).toEqual([])
    expect(collectSplitIds(null)).toEqual([])
    expect(findLeafByTabId(tree, 'tab-4')).toBe(inner.second)
    expect(findLeafByTabId(tree, 'tab-5')).toBe(left.first)
    expect(findLeafByTabId(tree, 'missing')).toBeNull()
    expect(findLeafByTabId(tree, null)).toBeNull()
    expect(findLeafByTabId(null, 'tab-4')).toBeNull()
    expect(findLeafByTabId({ type: 'other', first: inner, second: left }, 'tab-4')).toBeNull()
    // With a corrupt duplicate leaf, the first leaf in depth-first order wins.
    const firstTwin = makeLeaf('tab-4')
    expect(findLeafByTabId(makeSplit('left-right', firstTwin, inner, 0.5, asSplitId('root')), 'tab-4')).toBe(firstTwin)
    expect(findNodeById(tree, 'inner')).toBe(inner)
    expect(findNodeById(tree, 'left')).toBe(left)
    expect(findNodeById({ type: 'other', id: 'inner', first: inner, second: left }, 'inner')).toBeNull()
    // With a corrupt duplicate id, the first split in depth-first order wins.
    const twin = { ...left, id: asSplitId('inner') }
    expect(findNodeById(makeSplit('left-right', twin, inner, 0.5, asSplitId('root')), 'inner')).toBe(twin)
  })

  it('splits and moves on the requested axis and refuses unknown or duplicate leaves', () => {
    const next = ids()
    const pair = makeSplit('left-right', makeLeaf('tab-2'), makeLeaf('tab-3'), 0.5, next())
    expect(splitLeaf(pair, 'tab-2', { newTabId: 'tab-3' }, next)).toBe(pair)
    expect(splitLeaf(pair, 'missing', { newTabId: 'tab-4' }, next)).toBe(pair)
    expect(splitLeaf(pair, 'tab-2', { newTabId: 'tab-4', axis: 'top-bottom' }, next)).toMatchObject({
      first: { type: 'split', axis: 'top-bottom' },
    })
    expect(splitLeaf(pair, 'tab-2', { newTabId: 'tab-4' }, next)).toMatchObject({
      first: { type: 'split', axis: 'left-right', ratio: DEFAULT_NESTED_SPLIT_RATIO },
    })
    const tree = makeSplit('left-right', makeLeaf('tab-2'), makeSplit('left-right', makeLeaf('tab-3'), makeLeaf('tab-4'), 0.5, next()), 0.5, next())
    expect(moveLeafRelativeToTarget(tree, 'missing', 'tab-2', {}, next)).toBe(tree)
    expect(moveLeafRelativeToTarget(tree, 'tab-4', 'tab-2', { axis: 'top-bottom' }, next)).toMatchObject({
      first: { type: 'split', axis: 'top-bottom', first: { tabId: 'tab-2' }, second: { tabId: 'tab-4' } },
    })
    expect(moveLeafRelativeToTarget(tree, 'tab-4', 'tab-2', null, next)).toMatchObject({
      first: { type: 'split', axis: 'left-right', first: { tabId: 'tab-2' }, second: { tabId: 'tab-4' } },
    })
  })

  it('removes the last leaf to null and resizes only the named split', () => {
    expect(removeLeaf(makeLeaf('tab-2'), 'tab-2')).toBeNull()
    const inner = makeSplit('top-bottom', makeLeaf('tab-3'), makeLeaf('tab-4'), 0.5, asSplitId('inner'))
    const tree = makeSplit('left-right', makeLeaf('tab-2'), inner, 0.5, asSplitId('root'))
    const resized = setSplitRatio(tree, 'inner', 0.2)
    expect(resized).toMatchObject({ id: 'root', ratio: 0.5, second: { id: 'inner', ratio: 0.2 } })
    expect(resized && resized.type === 'split' ? resized.first : null).toBe(tree.first)
  })

  it('normalizes away malformed nodes and rebuilds only changed ancestors', () => {
    const a = makeLeaf('tab-2')
    const b = makeLeaf('tab-3')
    const bogus = { type: 'bogus' } as unknown as WorkspacePaneNode
    const split = (first: WorkspacePaneNode, second: WorkspacePaneNode, id = 'outer') =>
      ({ type: 'split', id: asSplitId(id), axis: 'top-bottom', ratio: 0.3, first, second }) as const
    expect(normalizeTree(bogus)).toBeNull()
    expect(normalizeTree({ ...split(a, b), id: asSplitId('') })).toBeNull()
    expect(normalizeTree(split(bogus, a))).toBe(a)
    expect(normalizeTree(split(a, bogus))).toBe(a)
    expect(normalizeTree(split(bogus, bogus))).toBeNull()
    const whole = split(a, b)
    expect(normalizeTree(whole)).toBe(whole)
    expect(normalizeTree(split(split(bogus, a, 'inner'), b))).toEqual(split(a, b))
    expect(normalizeTree(split(b, split(bogus, a, 'inner')))).toEqual(split(b, a))
  })

  it('names each structural error with its path', () => {
    const a = makeLeaf('tab-2')
    const node = (fields: Record<string, unknown>) => ({ type: 'split', id: 's', axis: 'left-right', ratio: 0.5, first: a, second: makeLeaf('tab-3'), ...fields })
    expect(validateTree('x').errors).toEqual(['unknown node type x at root'])
    expect(validateTree({ type: 'bogus' }).errors).toEqual(['unknown node type bogus at root'])
    expect(validateTree({ type: 'leaf' }).errors).toEqual(['leaf missing tabId at root'])
    expect(validateTree(node({ id: '' })).errors).toEqual(['split missing id at root'])
    expect(validateTree(node({ axis: 'diagonal' })).errors).toEqual(['invalid axis diagonal at root'])
    expect(validateTree(node({ ratio: -0.1 })).errors).toEqual(['invalid ratio -0.1 at root'])
    expect(validateTree(node({ ratio: 0 })).ok).toBe(true)
    expect(validateTree(node({ second: null })).errors).toEqual(['split missing a child at root'])
    expect(validateTree(node({ first: makeLeaf('tab-3') })).errors).toEqual(['duplicate tabId tab-3 at root.second'])
    expect(validateTree(node({ first: node({ first: { type: 'leaf' } }) })).errors).toEqual([
      'duplicate split id s at root.first',
      'leaf missing tabId at root.first.first',
      'duplicate tabId tab-3 at root.second',
    ])
  })
})

describe('workspace transitions', () => {
  const main = tab('tab-1', '#/folders')
  const second = tab('tab-2', '#/works/W2')
  const third = tab('tab-3', '#/people/P3')
  const fourth = tab('tab-4', '#/concepts/C4')
  const parked = tab('tab-5', '#/works/W5')

  function tiled(): WorkspaceState {
    const next = ids()
    return state({
      mode: 'tiled',
      tabs: [main, second, third, fourth, parked],
      mainTabId: main.id,
      focusedTabId: third.id,
      secondaryTree: makeSplit(
        'left-right',
        makeLeaf(second.id),
        makeSplit('top-bottom', makeLeaf(third.id), makeLeaf(fourth.id), 0.5, next()),
        0.5,
        next(),
      ),
    })
  }

  it('reorders tabs without touching main, focus, or the tree', () => {
    const current = tiled()
    freezeDeep(current)
    const moved = planReorder(current, 'tab-5', 'tab-2')
    expect(moved.ok).toBe(true)
    expect(moved.state.tabs.map((item) => item.id)).toEqual(['tab-1', 'tab-5', 'tab-2', 'tab-3', 'tab-4'])
    expect(moved.state.mainTabId).toBe(current.mainTabId)
    expect(moved.state.focusedTabId).toBe(current.focusedTabId)
    expect(moved.state.secondaryTree).toBe(current.secondaryTree)
    expect(current.tabs.map((item) => item.id)).toEqual(['tab-1', 'tab-2', 'tab-3', 'tab-4', 'tab-5'])
    expect(planReorder(current, 'missing', null).ok).toBe(false)
    expect(planReorder(current, 'tab-1', 'tab-1').ok).toBe(false)
  })

  it('focuses a visible secondary without promoting it to main', () => {
    const current = tiled()
    const focused = planFocus(current, 'tab-4', wide)
    expect(focused.ok).toBe(true)
    expect(focused.state.focusedTabId).toBe('tab-4')
    expect(focused.state.mainTabId).toBe('tab-1')
    expect(planFocus(current, 'tab-5', wide).ok).toBe(false)
    expect(planFocus(current, 'tab-4', narrow).ok).toBe(false)
    const hidden = { ...current, mode: 'stacked' as const, focusedTabId: main.id }
    expect(planFocus(hidden, 'tab-2', wide).ok).toBe(false)
    expect(planFocus(current, 'nope', wide).ok).toBe(false)
  })

  it('swaps main in place and cold-parks a main that cannot tile', () => {
    const current = tiled()
    freezeDeep(current)
    const swapped = planMakeMain(current, 'tab-4', true)
    expect(swapped.ok).toBe(true)
    expect(swapped.coldParkTabId).toBeNull()
    expect(swapped.state.mainTabId).toBe('tab-4')
    expect(swapped.state.focusedTabId).toBe('tab-4')
    expect(collectLeafTabIds(swapped.state.secondaryTree)).toEqual(['tab-2', 'tab-3', 'tab-1'])
    expect(collectLeafTabIds(current.secondaryTree)).toEqual(['tab-2', 'tab-3', 'tab-4'])
    const parkedMain = planMakeMain(current, 'tab-3', false)
    expect(parkedMain.coldParkTabId).toBe('tab-1')
    expect(collectLeafTabIds(parkedMain.state.secondaryTree)).toEqual(['tab-2', 'tab-4'])
    expect(parkedMain.state.mainTabId).toBe('tab-3')
    expect(planMakeMain(current, 'tab-5', true).ok).toBe(false)
    expect(planMakeMain(current, 'missing', true).ok).toBe(false)
  })

  it('hides one leaf, collapses, and keeps the logical tab', () => {
    const current = tiled()
    const hidden = planHideLeaf(current, 'tab-3')
    expect(hidden.ok).toBe(true)
    expect(collectLeafTabIds(hidden.state.secondaryTree)).toEqual(['tab-2', 'tab-4'])
    expect(hidden.state.focusedTabId).toBe('tab-4')
    expect(hidden.state.tabs.map((item) => item.id)).toContain('tab-3')
    expect(logicalTabRole(hidden.state, 'tab-3')).toBe('parked')
    const last = planHideLeaf(
      planHideLeaf(hidden.state, 'tab-2').state,
      'tab-4',
    )
    expect(last.state.secondaryTree).toBeNull()
    expect(last.state.mode).toBe('stacked')
    expect(last.state.focusedTabId).toBe('tab-1')
    expect(last.state.tabs).toHaveLength(5)
  })

  it('moves a leaf between branches and refuses main or a hidden layout', () => {
    const current = tiled()
    const next = ids()
    const moved = planMovePane(current, 'tab-4', 'tab-2', 'top-bottom', 'first', wide, next)
    expect(moved.ok).toBe(true)
    expect(collectLeafTabIds(moved.state.secondaryTree)).toEqual(['tab-4', 'tab-2', 'tab-3'])
    expect(moved.state.focusedTabId).toBe(current.focusedTabId)
    expect(planMovePane(current, 'tab-1', 'tab-2', 'left-right', 'second', wide, next).ok).toBe(false)
    expect(planMovePane(current, 'tab-4', 'tab-2', 'left-right', 'second', narrow, next).ok).toBe(false)
    expect(planMovePane(current, 'tab-4', 'tab-4', 'left-right', 'second', wide, next).ok).toBe(false)
  })

  it('refuses split insertion at the pane cap and for unknown ids', () => {
    const current = tiled()
    expect(collectLeafTabIds(current.secondaryTree)).toHaveLength(MAX_SECONDARY_LEAVES)
    expect(planSplitLeaf(current, 'tab-2', 'tab-5', 'left-right', 'second', ids()).ok).toBe(false)
    const room = planHideLeaf(current, 'tab-4').state
    expect(planSplitLeaf(room, 'missing', 'tab-5', 'left-right', 'second', ids()).ok).toBe(false)
    const inserted = planSplitLeaf(room, 'tab-2', 'tab-5', 'top-bottom', 'first', ids())
    expect(inserted.ok).toBe(true)
    expect(inserted.state.mode).toBe('tiled')
    expect(collectLeafTabIds(inserted.state.secondaryTree)).toEqual(['tab-5', 'tab-2', 'tab-3'])
    expect(planSplitLeaf(room, 'tab-2', 'tab-1', 'left-right', 'second', ids()).ok).toBe(false)
  })

  it('clamps root and nested ratios at the boundaries', () => {
    const current = tiled()
    expect(planMainSplitRatio(current, 2).ratio).toBe(1)
    expect(planMainSplitRatio(current, -1).ratio).toBe(0)
    expect(planMainSplitRatio(current, Number.NaN).ratio).toBe(0.58)
    expect(planMainSplitRatio(current, 0.25).state.mainSplitRatio).toBe(0.25)
    const splitId = current.secondaryTree && current.secondaryTree.type === 'split' ? current.secondaryTree.id : ''
    expect(planNestedSplitRatio(current, splitId, 9).ratio).toBe(1)
    expect(planNestedSplitRatio(current, splitId, -3).ratio).toBe(0)
    expect(planNestedSplitRatio(current, 'missing', 0.2).ok).toBe(false)
    const nested = planNestedSplitRatio(current, splitId, 0.1)
    expect(nested.state.secondaryTree).not.toBe(current.secondaryTree)
    expect(current.mainSplitRatio).toBe(0.58)
  })

  it('keeps a hidden split logical while only main is visible', () => {
    const hidden = { ...tiled(), mode: 'stacked' as const, focusedTabId: main.id }
    expect(validateWorkspace(hidden).ok).toBe(true)
    expect(visibleTabIds(hidden, wide)).toEqual(['tab-1'])
    expect(hiddenSecondaryTabIds(hidden, wide)).toEqual(['tab-2', 'tab-3', 'tab-4'])
    expect(parkedTabIds(hidden)).toEqual(['tab-5'])
    expect(logicalTabRole(hidden, 'tab-2')).toBe('secondary')
    expect(visibleTabIds(tiled(), wide)).toEqual(['tab-1', 'tab-2', 'tab-3', 'tab-4'])
    expect(visibleTabIds(tiled(), narrow)).toEqual(['tab-1'])
  })

  it('closes a secondary without promoting and closes main by role swap', () => {
    const current = tiled()
    const closed = planCloseTab(current, 'tab-2', null)
    expect(closed.ok).toBe(true)
    expect(closed.state.mainTabId).toBe('tab-1')
    expect(closed.state.focusedTabId).toBe('tab-3')
    expect(collectLeafTabIds(closed.state.secondaryTree)).toEqual(['tab-3', 'tab-4'])
    expect(closed.state.tabs.map((item) => item.id)).not.toContain('tab-2')
    expect(validateWorkspace(closed.state).ok).toBe(true)
    const promoted = planCloseTab(current, 'tab-1', null)
    expect(promoted.promotedLeaf).toBe(true)
    expect(promoted.state.mainTabId).toBe('tab-2')
    expect(collectLeafTabIds(promoted.state.secondaryTree)).toEqual(['tab-3', 'tab-4'])
    const only = state({ tabs: [main], mainTabId: main.id, focusedTabId: main.id })
    const last = planCloseTab(only, 'tab-1', null)
    expect(last.needsHomeTab).toBe(true)
    expect(last.ok).toBe(false)
    expect(last.state).toBe(only)
    const home = tab('tab-9', '#/folders')
    const replaced = planCloseTab(only, 'tab-1', home)
    expect(replaced.ok).toBe(true)
    expect(replaced.needsHomeTab).toBe(false)
    expect(replaced.state.mainTabId).toBe('tab-9')
    expect(replaced.state.tabs).toEqual([home])
  })

  it('puts closed tabs back at their places and refuses a tab that is open', () => {
    const current = tiled()
    const left = planCloseTab(planCloseTab(current, 'tab-2', null).state, 'tab-3', null).state
    const back = planReopenTabs(left, [1, 2].map((index) => ({ tab: current.tabs[index], index })))
    expect(back.ok).toBe(true)
    expect(back.state.tabs).toEqual(current.tabs)
    expect(back.state.secondaryTree).toBe(left.secondaryTree)
    expect(planReopenTabs(left, [{ tab: current.tabs[2], index: 40 }]).state.tabs.at(-1)).toBe(current.tabs[2])
    expect(planReopenTabs(current, [{ tab: current.tabs[1], index: 0 }])).toEqual({ ok: false, state: current })
    expect(planReopenTabs(current, []).ok).toBe(false)
  })

  it('puts closed panes back, and never drops a pane or shows a tab twice', () => {
    const before = tiled()
    const closed = planCloseTab(before, 'tab-2', null).state
    const tabs = planReopenTabs(closed, [{ tab: before.tabs[1], index: 1 }]).state
    const back = planReopenPanes(tabs, before)
    expect(back.ok).toBe(true)
    expect(back.state.secondaryTree).toEqual(before.secondaryTree)
    expect(back.state.focusedTabId).toBe('tab-1')
    expect(validateWorkspace(back.state).ok).toBe(true)
    expect(planReopenPanes(closed, before)).toEqual({ ok: false, state: closed })
    const promoted = planMakeMain(before, 'tab-2', false).state
    expect(planReopenPanes(promoted, before).ok).toBe(false)
    expect(planReopenPanes(before, { mode: 'tiled', secondaryTree: { type: 'leaf', tabId: before.tabs[1].id } }).ok).toBe(false)
    expect(planReopenPanes(before, { mode: 'stacked', secondaryTree: null }).ok).toBe(false)
  })

  it('refuses a pane change that would lose a pane or show a tab twice, and keeps the panes', () => {
    const current = tiled()
    const refused = [
      planMovePane(current, 'tab-3', 'tab-3', 'left-right', 'second', wide, ids()),
      planMovePane(current, 'tab-3', 'tab-1', 'left-right', 'second', wide, ids()),
      planMovePane(current, 'tab-1', 'tab-3', 'left-right', 'second', wide, ids()),
      planMovePane(current, 'tab-3', 'tab-5', 'left-right', 'second', wide, ids()),
      planMovePane(current, 'tab-5', 'tab-3', 'left-right', 'second', wide, ids()),
      planMovePane(current, '', 'tab-3', 'left-right', 'second', wide, ids()),
      planMovePane(current, 'tab-3', '', 'left-right', 'second', wide, ids()),
      planSplitLeaf(planHideLeaf(current, 'tab-4').state, 'tab-2', 'tab-3', 'left-right', 'second', ids()),
    ]
    for (const plan of refused) {
      expect(plan.ok).toBe(false)
      expect(collectLeafTabIds(plan.state.secondaryTree).slice(0, 2)).toEqual(['tab-2', 'tab-3'])
    }
    expect(refused.slice(0, 7).every((plan) => plan.state === current)).toBe(true)
  })

  it('closing a hidden pane returns focus to Main even when the focus was wrong', () => {
    const wrong = { ...tiled(), mode: 'stacked' as const, focusedTabId: third.id }
    expect(planCloseTab(wrong, 'tab-2', null).state.focusedTabId).toBe('tab-1')
  })

  it('puts back no panes when none were closed', () => {
    const none = state({ tabs: [main, second], focusedTabId: second.id })
    expect(planReopenPanes(none, { mode: 'stacked', secondaryTree: null })).toEqual({ ok: false, state: none })
  })

  it('keeps focus when closing an unfocused secondary and forces main in stacked mode', () => {
    const current = tiled()
    const unfocused = planCloseTab(current, 'tab-4', null)
    expect(unfocused.ok).toBe(true)
    expect(unfocused.state.mode).toBe('tiled')
    expect(unfocused.state.focusedTabId).toBe('tab-3')
    expect(validateWorkspace(unfocused.state).ok).toBe(true)
    const owned = planCloseTab(current, 'tab-3', null)
    expect(owned.state.focusedTabId).toBe('tab-4')
    expect(validateWorkspace(owned.state).ok).toBe(true)
    const hidden = { ...tiled(), mode: 'stacked' as const, focusedTabId: main.id }
    const closedHidden = planCloseTab(hidden, 'tab-2', null)
    expect(closedHidden.ok).toBe(true)
    expect(closedHidden.state.mode).toBe('stacked')
    expect(closedHidden.state.focusedTabId).toBe(main.id)
    expect(collectLeafTabIds(closedHidden.state.secondaryTree)).toEqual(['tab-3', 'tab-4'])
    expect(validateWorkspace(closedHidden.state).ok).toBe(true)
  })

  it('activates a visible secondary by focus and a parked tab by making it main', () => {
    const current = tiled()
    const focused = planActivate(current, 'tab-2', wide, { oldMainSupportsTile: true })
    expect(focused.ok && focused.kind).toBe('focus-secondary')
    if (focused.ok && focused.kind === 'focus-secondary') {
      expect(focused.state.mainTabId).toBe('tab-1')
      expect(focused.state.focusedTabId).toBe('tab-2')
    }
    const parkedActivate = planActivate(current, 'tab-5', wide, { oldMainSupportsTile: true })
    expect(parkedActivate.ok && parkedActivate.kind).toBe('set-main')
    if (parkedActivate.ok && parkedActivate.kind === 'set-main') {
      expect(parkedActivate.state.mainTabId).toBe('tab-5')
      expect(parkedActivate.state.secondaryTree).toBe(current.secondaryTree)
    }
  })

  it('updates tab history without mutating the input tab', () => {
    const current = tab('tab-1', '#/folders')
    freezeDeep(current)
    const next = planTabHistory(current, '#/works/W1', false, { title: 'Work', icon: 'book' })
    expect(current.route).toBe('#/folders')
    expect(next.history).toEqual(['#/folders', '#/works/W1'])
    expect(next.historyIndex).toBe(1)
    const replaced = planTabHistory(next, '#/people/P1', true, { title: 'Person', icon: 'user' })
    expect(replaced.history).toEqual(['#/folders', '#/people/P1'])
    expect(next.history[1]).toBe('#/works/W1')
  })

  it('copies the external snapshot off the live objects', () => {
    const current = tiled()
    const snap = workspaceSnapshot(current)
    expect(snap.tabs[0]).not.toBe(current.tabs[0])
    expect(snap.tabs[0].history).not.toBe(current.tabs[0].history)
    expect(snap.secondaryTree).not.toBe(current.secondaryTree)
    expect(snap.secondaryTree).toEqual(current.secondaryTree)
    expect(validateWorkspace(current).ok).toBe(true)
  })

  it('reports unchanged results exactly for no-op and refused transitions', () => {
    const current = tiled()
    expect(planMakeMain(current, 'missing', true)).toEqual({ ok: false, changed: false, state: current, coldParkTabId: null })
    expect(planMakeMain(current, 'tab-5', true)).toEqual({ ok: false, changed: false, state: current, coldParkTabId: null })
    const toMain = planMakeMain(current, 'tab-1', true)
    expect(toMain).toMatchObject({ ok: true, changed: true, coldParkTabId: null })
    expect(toMain.state.focusedTabId).toBe('tab-1')
    expect(toMain.state.secondaryTree).toBe(current.secondaryTree)
    expect(planMakeMain(toMain.state, 'tab-1', true)).toEqual({ ok: true, changed: false, state: toMain.state, coldParkTabId: null })
    expect(planFocus(current, 'nope', wide)).toEqual({ ok: false, changed: false, state: current })
    expect(planFocus(current, 'tab-5', wide)).toEqual({ ok: false, changed: false, state: current })
    expect(planHideLeaf(current, 'tab-5')).toEqual({ ok: false, state: current })
    expect(planCloseTab(current, 'missing', null)).toEqual({
      ok: false, needsHomeTab: false, state: current, successorId: null, promotedLeaf: false,
    })
    expect(planCloseTab(current, 'tab-2', null).promotedLeaf).toBe(false)
    expect(planMainSplitRatio(current, 0.58).state).toBe(current)
    const splitId = current.secondaryTree && current.secondaryTree.type === 'split' ? current.secondaryTree.id : ''
    expect(planNestedSplitRatio(current, splitId, 0.1)).toMatchObject({ ok: true, ratio: 0.1 })
  })

  it('cold-parks nothing when Main is absent and keeps focus when hiding an unfocused leaf', () => {
    const current = tiled()
    const noMain = planMakeMain({ ...current, mainTabId: null }, 'tab-2', false)
    expect(noMain.ok).toBe(true)
    expect(noMain.coldParkTabId).toBeNull()
    expect(noMain.state.mainTabId).toBe('tab-2')
    expect(planHideLeaf({ ...current, focusedTabId: fourth.id }, 'tab-2').state.focusedTabId).toBe('tab-4')
  })

  it('appends a reordered tab when the anchor tab is unknown', () => {
    const moved = planReorder(tiled(), 'tab-2', 'missing')
    expect(moved.ok).toBe(true)
    expect(moved.state.tabs.map((item) => item.id)).toEqual(['tab-1', 'tab-3', 'tab-4', 'tab-5', 'tab-2'])
  })

  it('moves a pane on the requested axis and defaults to a left-right split after the target', () => {
    const current = tiled()
    const vertical = planMovePane(current, 'tab-4', 'tab-2', 'top-bottom', 'first', wide, ids())
    expect(vertical.state.secondaryTree).toMatchObject({
      first: { type: 'split', axis: 'top-bottom', first: { tabId: 'tab-4' }, second: { tabId: 'tab-2' } },
    })
    const fallback = planMovePane(current, 'tab-4', 'tab-2', 'diagonal', 'middle', wide, ids())
    expect(fallback.state.secondaryTree).toMatchObject({
      first: { type: 'split', axis: 'left-right', first: { tabId: 'tab-2' }, second: { tabId: 'tab-4' } },
    })
    expect(planMovePane(current, 'tab-5', 'tab-2', 'left-right', 'second', wide, ids())).toEqual({ ok: false, state: current })
  })

  it('shows, hides, and refuses split modes', () => {
    const current = tiled()
    expect(planSetMode(current, 'grid', wide)).toEqual({ ok: false, state: current })
    const bare = state({ tabs: [main] })
    expect(planSetMode(bare, 'tiled', wide)).toEqual({ ok: false, state: bare })
    const hidden = { ...current, mode: 'stacked' as const, focusedTabId: main.id }
    expect(planSetMode(hidden, 'stacked', wide)).toEqual({ ok: true, kind: 'noop', state: hidden })
    const shown = planSetMode(hidden, 'tiled', wide)
    expect(shown.ok && shown.kind).toBe('show')
    expect(shown.state).toMatchObject({ mode: 'tiled', focusedTabId: 'tab-1' })
    const narrowHide = planSetMode(current, 'stacked', narrow)
    expect(narrowHide).toMatchObject({ ok: true, kind: 'hide', leafIds: ['tab-2', 'tab-3', 'tab-4'] })
    expect(narrowHide.state).toMatchObject({ mode: 'stacked', focusedTabId: 'tab-1' })
    expect(narrowHide.state.secondaryTree).toBe(current.secondaryTree)
  })

  it('updates the current entry when the route is unchanged or matches the kept history', () => {
    const current = { ...tab('tab-1', '#/folders'), history: ['#/folders', '#/works/W1'], historyIndex: 0 }
    const same = planTabHistory(current, '#/folders', false, { title: 'Folders', icon: 'folder' })
    expect(same).toEqual({ ...current, title: 'Folders', icon: 'folder' })
    const drifted = { ...current, route: '#/works/W1' }
    const back = planTabHistory(drifted, '#/folders', false, { title: 'Folders', icon: 'folder' })
    expect(back.route).toBe('#/folders')
    expect(back.history).toEqual(['#/folders'])
    expect(back.historyIndex).toBe(0)
  })

  it('activates Main by focus, a Secondary from popstate by promotion, and refuses unknown tabs', () => {
    const current = tiled()
    expect(planActivate(current, 'missing', wide, { oldMainSupportsTile: true })).toEqual({ ok: false, state: current })
    const mainFocus = planActivate(current, 'tab-1', wide, { oldMainSupportsTile: true })
    expect(mainFocus).toMatchObject({ ok: true, kind: 'focus-main', changed: true })
    expect(mainFocus.state.focusedTabId).toBe('tab-1')
    const reloadMain = planActivate(current, 'tab-1', wide, { fromPopstate: true, oldMainSupportsTile: true })
    expect(reloadMain).toMatchObject({ ok: true, kind: 'set-main', previousMainId: 'tab-1' })
    const promoted = planActivate(current, 'tab-3', wide, { fromPopstate: true, oldMainSupportsTile: false })
    expect(promoted).toMatchObject({ ok: true, kind: 'promote', previousMainId: 'tab-1', coldParkTabId: 'tab-1' })
    expect(promoted.state.mainTabId).toBe('tab-3')
    expect(collectLeafTabIds(promoted.state.secondaryTree)).toEqual(['tab-2', 'tab-4'])
    const hiddenPromote = planActivate(current, 'tab-2', narrow, { oldMainSupportsTile: true })
    expect(hiddenPromote).toMatchObject({ ok: true, kind: 'promote', coldParkTabId: null })
    expect(collectLeafTabIds(hiddenPromote.state.secondaryTree)).toEqual(['tab-1', 'tab-3', 'tab-4'])
  })

  it('closes the last leaf to stacked and moves focus only off the closed leaf', () => {
    const single = state({
      mode: 'tiled', tabs: [main, second], mainTabId: main.id, focusedTabId: main.id, secondaryTree: makeLeaf(second.id),
    })
    const closed = planCloseTab(single, 'tab-2', null)
    expect(closed.state).toMatchObject({ mode: 'stacked', secondaryTree: null, focusedTabId: 'tab-1' })
    const focusedElsewhere = { ...tiled(), focusedTabId: fourth.id }
    expect(planCloseTab(focusedElsewhere, 'tab-2', null).state.focusedTabId).toBe('tab-4')
  })

  it('closes Main to the first leaf, or to a neighbour tab when no split exists', () => {
    const leafOnly = state({
      mode: 'tiled', tabs: [main, second, third], mainTabId: main.id, focusedTabId: main.id, secondaryTree: makeLeaf(third.id),
    })
    const promoted = planCloseTab(leafOnly, 'tab-1', null)
    expect(promoted).toMatchObject({ ok: true, successorId: 'tab-3', promotedLeaf: true })
    expect(promoted.state).toMatchObject({ mainTabId: 'tab-3', mode: 'stacked', secondaryTree: null })
    const kept = planCloseTab(tiled(), 'tab-1', null)
    expect(kept.state.mode).toBe('tiled')
    const stacked = state({ tabs: [second, main, third], mainTabId: main.id, focusedTabId: main.id })
    const nextTab = planCloseTab(stacked, 'tab-1', null)
    expect(nextTab).toMatchObject({ ok: true, successorId: 'tab-3', promotedLeaf: false })
    expect(nextTab.state).toMatchObject({ mainTabId: 'tab-3', mode: 'stacked', secondaryTree: null })
    const lastTab = state({ tabs: [second, main], mainTabId: main.id, focusedTabId: main.id })
    expect(planCloseTab(lastTab, 'tab-1', null).successorId).toBe('tab-2')
    const home = tab('tab-9', '#/folders')
    expect(planCloseTab(state({ tabs: [main] }), 'tab-1', home).promotedLeaf).toBe(false)
    expect(planCloseTab(state({ tabs: [main] }), 'tab-1', null).promotedLeaf).toBe(false)
  })

  it('rejects main inside the tree, a missing focus, and a tiled workspace with no tree', () => {
    const current = tiled()
    const illegal = {
      ...current,
      secondaryTree: makeLeaf(current.mainTabId || 'tab-1'),
    }
    expect(validateWorkspace(illegal).ok).toBe(false)
    expect(validateWorkspace({ ...current, focusedTabId: asTabId('tab-missing') }).ok).toBe(false)
    expect(validateWorkspace({ ...current, mode: 'tiled', secondaryTree: null }).ok).toBe(false)
    const repaired = repairWorkspaceState({
      ...current,
      secondaryTree: makeSplit('left-right', makeLeaf('tab-1'), makeLeaf('tab-2'), 0.5, asSplitId('split-1')),
    })
    expect(collectLeafTabIds(repaired.secondaryTree)).toEqual(['tab-2'])
  })
})

describe('command boundary', () => {
  const main = tab('tab-1', '#/folders')
  const second = tab('tab-2', '#/works/W2')

  function base(): WorkspaceState {
    return state({
      mode: 'tiled',
      tabs: [main, second],
      mainTabId: main.id,
      focusedTabId: second.id,
      secondaryTree: makeLeaf(second.id),
    })
  }

  it('does not treat focus as a main promotion and names no leave preflight', () => {
    const result = applyWorkspaceCommand(base(), { type: 'focus', tabId: 'tab-2' }, {
      narrowFallback: false,
      homeHash: '#/folders',
    })
    expect(result.ok).toBe(true)
    expect(result.state.mainTabId).toBe('tab-1')
    expect(result.preflight).toEqual({ type: 'none' })
    expect(result.effects.some((effect) => effect.type === 'commit-main-url')).toBe(false)
  })

  it('requires leave before hiding a mounted secondary and before demoting an untileable main', () => {
    const current = base()
    expect(preflightHideLeaf(current, 'tab-2', {
      narrowFallback: false,
      homeHash: '#/folders',
      mounted: true,
    })).toEqual({ type: 'leave-tab', tabId: 'tab-2', nextHash: '#/folders' })
    expect(preflightHideLeaf(current, 'tab-2', {
      narrowFallback: true,
      homeHash: '#/folders',
      mounted: false,
    })).toEqual({ type: 'none' })
    expect(preflightMakeMain(current, 'tab-2', {
      narrowFallback: false,
      homeHash: '#/folders',
      oldMainSupportsTile: false,
    })).toMatchObject({ type: 'main-promotion', requiresLeave: true, oldMainId: 'tab-1' })
    expect(preflightMakeMain(current, 'tab-2', {
      narrowFallback: false,
      homeHash: '#/folders',
      oldMainSupportsTile: true,
    })).toMatchObject({ requiresLeave: false })
    const hidden = applyWorkspaceCommand(current, { type: 'move-pane', sourceTabId: 'tab-2', targetTabId: 'tab-2', axis: 'left-right', placement: 'second' }, {
      narrowFallback: false,
      homeHash: '#/folders',
      nextSplitId: ids(),
    })
    expect(hidden.ok).toBe(false)
    expect(hidden.state).toBe(current)
  })

  it('preflights and parks only mounted secondary leaves when hiding split', () => {
    const current = base()
    const context = {
      narrowFallback: false,
      homeHash: '#/folders',
      mountedTabIds: [main.id, second.id, 'tab-parked'],
    }
    expect(preflightSetMode(current, 'stacked', context)).toEqual({
      type: 'leave-tabs',
      tabIds: [second.id],
      nextHash: '#/folders',
    })
    const hidden = applyWorkspaceCommand(current, { type: 'set-mode', mode: 'stacked' }, context)
    expect(hidden.ok).toBe(true)
    expect(hidden.preflight).toEqual({ type: 'leave-tabs', tabIds: ['tab-2'], nextHash: '#/folders' })
    expect(hidden.effects.filter((effect) => effect.type === 'cold-park')).toEqual([
      { type: 'cold-park', tabId: 'tab-2' },
    ])
  })

  it('reports last-tab close as an explicit non-success', () => {
    const only = state({ tabs: [main], mainTabId: main.id, focusedTabId: main.id })
    const result = applyWorkspaceCommand(only, { type: 'close-tab', tabId: main.id, homeTab: null }, {
      narrowFallback: false,
      homeHash: '#/folders',
    })
    expect(result.ok).toBe(false)
    expect(result.needsHomeTab).toBe(true)
    expect(result.changed).toBe(false)
    expect(result.state).toBe(only)
    expect(result.effects).toEqual([])
  })

  it('routes main close to a real successor but leaves parked and hidden tabs alone', () => {
    const current = base()
    const context = { narrowFallback: false, homeHash: '#/folders' }
    expect(preflightCloseTab(current, main.id, context)).toEqual({
      type: 'leave-tab', tabId: main.id, nextHash: second.route,
    })
    expect(preflightCloseTab(current, second.id, context)).toEqual({
      type: 'leave-tab', tabId: second.id, nextHash: '#/folders',
    })
    const parked = tab('tab-3')
    const withParked = { ...current, tabs: [...current.tabs, parked] }
    expect(preflightCloseTab(withParked, parked.id, context)).toEqual({ type: 'none' })
    expect(preflightCloseTab(current, 'missing', context)).toEqual({ type: 'none' })
    const hidden = { ...current, mode: 'stacked' as const, focusedTabId: main.id }
    expect(preflightCloseTab(hidden, second.id, context)).toEqual({ type: 'none' })
    expect(preflightCloseTab(current, second.id, { ...context, narrowFallback: true })).toEqual({ type: 'none' })
  })

  it('rejects invisible focus and skips effects on an already-focused tab', () => {
    const current = base()
    const context = { narrowFallback: false, homeHash: '#/folders' }
    const already = applyWorkspaceCommand(current, { type: 'focus', tabId: second.id }, context)
    expect(already).toMatchObject({ ok: true, changed: false, state: current, effects: [] })
    for (const [tabId, presentation] of [
      ['missing', context],
      [second.id, { ...context, narrowFallback: true }],
    ] as const) {
      const rejected = applyWorkspaceCommand(current, { type: 'focus', tabId }, presentation)
      expect(rejected).toMatchObject({ ok: false, changed: false, state: current, effects: [] })
    }
    const mainFocus = applyWorkspaceCommand(current, { type: 'focus', tabId: main.id }, context)
    expect(mainFocus.state.mainTabId).toBe(main.id)
    expect(mainFocus.state.focusedTabId).toBe(main.id)
    expect(mainFocus.effects).toEqual([{ type: 'paint-focus' }, { type: 'refresh-focused-panel' }])
    expect(mainFocus.preflight).toEqual({ type: 'none' })
  })

  it('distinguishes a role swap from cold-parking an untileable Main', () => {
    const current = base()
    const command = { type: 'make-main' as const, tabId: second.id }
    const context = { narrowFallback: false, homeHash: '#/folders' }
    const swapped = applyWorkspaceCommand(current, command, { ...context, oldMainSupportsTile: true })
    expect(swapped).toMatchObject({ ok: true, changed: true })
    expect(swapped.preflight).toEqual({
      type: 'main-promotion', oldMainId: main.id, requiresLeave: false, nextHash: main.route,
    })
    expect(swapped.state.mainTabId).toBe(second.id)
    expect(swapped.state.mode).toBe('tiled')
    expect(swapped.state.secondaryTree).toEqual(makeLeaf(main.id))
    expect(swapped.effects.some((effect) => effect.type === 'cold-park')).toBe(false)

    const parked = applyWorkspaceCommand(current, command, { ...context, oldMainSupportsTile: false })
    expect(parked.preflight).toEqual({
      type: 'main-promotion', oldMainId: main.id, requiresLeave: true, nextHash: main.route,
    })
    expect(parked.state.mainTabId).toBe(second.id)
    expect(parked.state.mode).toBe('stacked')
    expect(parked.state.secondaryTree).toBeNull()
    expect(parked.effects).toContainEqual({ type: 'cold-park', tabId: main.id })
    expect(parked.effects).toContainEqual({
      type: 'commit-main-url', tabId: second.id, history: 'replace',
    })
    expect(current.mainTabId).toBe(main.id)
    expect(validateWorkspace(swapped.state).ok).toBe(true)
    expect(validateWorkspace(parked.state).ok).toBe(true)
  })

  it('hides an already-hidden secondary without prompting or parking an unmounted pane', () => {
    const current = { ...base(), mode: 'stacked' as const, focusedTabId: main.id }
    const context = { narrowFallback: false, homeHash: '#/folders', mounted: true }
    const removed = applyWorkspaceCommand(current, { type: 'hide-leaf', tabId: second.id }, context)
    expect(removed).toMatchObject({ ok: true, changed: true })
    expect(removed.preflight).toEqual({ type: 'none' })
    expect(removed.effects.some((effect) => effect.type === 'cold-park')).toBe(false)
    expect(removed.state.secondaryTree).toBeNull()
    expect(removed.state.focusedTabId).toBe(main.id)
    expect(validateWorkspace(removed.state).ok).toBe(true)
    expect(current.secondaryTree).toEqual(makeLeaf(second.id))
    expect(applyWorkspaceCommand(current, { type: 'hide-leaf', tabId: 'missing' }, context))
      .toMatchObject({ ok: false, changed: false, state: current, effects: [] })
  })

  it('preserves command failure and no-op contracts before performing effects', () => {
    const current = base()
    const context = { narrowFallback: false, homeHash: '#/folders' }
    const attempts = [
      { type: 'set-mode' as const, mode: 'invalid' },
      { type: 'move-pane' as const, sourceTabId: second.id, targetTabId: second.id, axis: 'left-right', placement: 'first' },
      { type: 'close-tab' as const, tabId: 'missing', homeTab: null },
    ]
    for (const command of attempts) {
      const result = applyWorkspaceCommand(current, command, context)
      expect(result).toMatchObject({ ok: false, changed: false, state: current, effects: [] })
      expect(result.preflight).toEqual({ type: 'none' })
    }

    // The new tab is valid and in state.tabs: only the missing ID factory blocks this split.
    const splitReady = { ...current, tabs: [...current.tabs, tab('tab-3')] }
    const splitCommand = {
      type: 'split-leaf' as const,
      targetTabId: second.id,
      newTabId: 'tab-3',
      axis: 'left-right',
      placement: 'first',
    }
    const noFactory = applyWorkspaceCommand(splitReady, splitCommand, context)
    expect(noFactory).toMatchObject({ ok: false, changed: false, state: splitReady, effects: [] })
    expect(noFactory.preflight).toEqual({ type: 'none' })
    const withFactory = applyWorkspaceCommand(splitReady, splitCommand, { ...context, nextSplitId: ids() })
    expect(withFactory.ok).toBe(true)
    expect(withFactory.changed).toBe(true)
    expect(collectLeafTabIds(withFactory.state.secondaryTree)).toEqual(['tab-3', second.id])
    expect(validateWorkspace(withFactory.state).ok).toBe(true)

    const hidden = { ...current, mode: 'stacked' as const, focusedTabId: main.id }
    const unchanged = applyWorkspaceCommand(hidden, { type: 'set-mode', mode: 'stacked' }, context)
    expect(unchanged).toMatchObject({ ok: true, changed: false, state: hidden, effects: [] })
    expect(preflightSetMode(current, 'stacked', { ...context, narrowFallback: true, mountedTabIds: [second.id] }))
      .toEqual({ type: 'none' })
  })

  it('keeps close effects scoped to the destroyed tab and the new Main', () => {
    const current = base()
    const context = { narrowFallback: false, homeHash: '#/folders' }
    const promoted = applyWorkspaceCommand(current, { type: 'close-tab', tabId: main.id, homeTab: null }, context)
    expect(promoted.ok).toBe(true)
    expect(promoted.preflight).toEqual({ type: 'leave-tab', tabId: main.id, nextHash: second.route })
    expect(promoted.state.mainTabId).toBe(second.id)
    expect(promoted.effects).toEqual([
      { type: 'destroy-context', tabId: main.id },
      { type: 'commit-main-url', tabId: second.id, history: 'replace' },
      { type: 'paint-and-restore', tabId: second.id },
    ])
    const secondary = applyWorkspaceCommand(current, { type: 'close-tab', tabId: second.id, homeTab: null }, context)
    expect(secondary.state.mainTabId).toBe(main.id)
    expect(secondary.effects).toEqual([
      { type: 'destroy-context', tabId: second.id },
      { type: 'paint-and-restore', tabId: main.id },
    ])
    const only = state({ tabs: [main] })
    const home = tab('home', '#/folders')
    const replacement = applyWorkspaceCommand(only, { type: 'close-tab', tabId: main.id, homeTab: home }, context)
    expect(replacement.ok).toBe(true)
    expect(replacement.state.mainTabId).toBe(home.id)
    expect(replacement.effects).toContainEqual({ type: 'commit-main-url', tabId: home.id, history: 'replace' })
    expect(validateWorkspace(replacement.state).ok).toBe(true)
  })

  it('preflights only mounted visible secondaries when hiding a split', () => {
    const current = base()
    const context = {
      narrowFallback: false,
      homeHash: '#/folders',
      mountedTabIds: [main.id, second.id, 'not-a-leaf'],
    }
    const hiding = applyWorkspaceCommand(current, { type: 'set-mode', mode: 'stacked' }, context)
    expect(hiding.preflight).toEqual({
      type: 'leave-tabs', tabIds: [second.id], nextHash: '#/folders',
    })
    expect(hiding.effects.filter((effect) => effect.type === 'cold-park')).toEqual([
      { type: 'cold-park', tabId: second.id },
    ])
    const hidden = { ...current, mode: 'stacked' as const, focusedTabId: main.id }
    const showing = applyWorkspaceCommand(hidden, { type: 'set-mode', mode: 'tiled' }, context)
    expect(showing.ok).toBe(true)
    expect(showing.state.mode).toBe('tiled')
    expect(showing.preflight).toEqual({ type: 'none' })
    expect(showing.effects.some((effect) => effect.type === 'cold-park')).toBe(false)
  })

  it('splits and moves secondary leaves without ever relocating Main', () => {
    const third = tab('tab-3')
    const current = { ...base(), tabs: [main, second, third] }
    const context = { narrowFallback: false, homeHash: '#/folders', nextSplitId: ids() }
    const split = applyWorkspaceCommand(current, {
      type: 'split-leaf', targetTabId: second.id, newTabId: third.id,
      axis: 'top-bottom', placement: 'first',
    }, context)
    expect(split.ok).toBe(true)
    expect(collectLeafTabIds(split.state.secondaryTree)).toEqual([third.id, second.id])
    expect(split.state.mainTabId).toBe(main.id)
    expect(validateWorkspace(split.state).ok).toBe(true)
    const moved = applyWorkspaceCommand(split.state, {
      type: 'move-pane', sourceTabId: third.id, targetTabId: second.id,
      axis: 'left-right', placement: 'second',
    }, context)
    expect(moved.ok).toBe(true)
    expect(collectLeafTabIds(moved.state.secondaryTree)).toEqual([second.id, third.id])
    expect(moved.state.mainTabId).toBe(main.id)
    expect(validateWorkspace(moved.state).ok).toBe(true)
    expect(current.secondaryTree).toEqual(makeLeaf(second.id))
  })
})

describe('workspace state recovery and snapshot boundaries', () => {
  const main = tab('main', '#/folders')
  const secondary = tab('secondary')
  const parked = tab('parked')

  function tiledState(): WorkspaceState {
    return state({
      mode: 'tiled',
      tabs: [main, secondary, parked],
      mainTabId: main.id,
      focusedTabId: secondary.id,
      secondaryTree: makeLeaf(secondary.id),
    })
  }

  it('recovers an absent Main from the first tab and restores stacked focus', () => {
    const current = state({ tabs: [main, secondary], mainTabId: null, focusedTabId: null })
    const repaired = repairWorkspaceState(current)
    expect(repaired).not.toBe(current)
    expect(repaired.mainTabId).toBe(main.id)
    expect(repaired.focusedTabId).toBe(main.id)
    expect(repaired.mode).toBe('stacked')
    expect(validateWorkspace(repaired)).toEqual({ ok: true, errors: [] })
    expect(current.mainTabId).toBeNull()
    expect(current.focusedTabId).toBeNull()
  })

  it('preserves a hidden Secondary tree while repairing stacked-mode focus', () => {
    const current = state({
      tabs: [main, secondary],
      mainTabId: main.id,
      focusedTabId: secondary.id,
      mode: 'stacked',
      secondaryTree: makeLeaf(secondary.id),
    })
    freezeDeep(current)
    const repaired = repairWorkspaceState(current)
    expect(repaired.focusedTabId).toBe(main.id)
    expect(repaired.secondaryTree).toBe(current.secondaryTree)
    expect(repaired.mode).toBe('stacked')
    expect(validateWorkspace(repaired).ok).toBe(true)
    expect(repairWorkspaceState(repaired)).toBe(repaired)
  })

  it('repairs focus on a parked tab without promoting or displaying it', () => {
    const current = { ...tiledState(), focusedTabId: parked.id }
    const repaired = repairWorkspaceState(current)
    expect(repaired.mainTabId).toBe(main.id)
    expect(repaired.focusedTabId).toBe(main.id)
    expect(repaired.mode).toBe('tiled')
    expect(repaired.secondaryTree).toBe(current.secondaryTree)
    expect(repaired.tabs).toBe(current.tabs)
    expect(validateWorkspace(repaired).ok).toBe(true)
  })

  it('removes nonexistent and Main leaves without discarding a surviving Secondary', () => {
    const nested = makeSplit(
      'top-bottom', makeLeaf('deleted'), makeLeaf(secondary.id), 0.4, asSplitId('inner'),
    )
    const root = makeSplit('left-right', makeLeaf(main.id), nested, 0.5, asSplitId('outer'))
    const current = { ...tiledState(), secondaryTree: root }
    freezeDeep(current)
    const repaired = repairWorkspaceState(current)
    expect(repaired.secondaryTree).toEqual(makeLeaf(secondary.id))
    expect(repaired.mode).toBe('tiled')
    expect(repaired.focusedTabId).toBe(secondary.id)
    expect(validateWorkspace(repaired).ok).toBe(true)
    expect(current.secondaryTree).toBe(root)
  })

  it('collapses an emptied Secondary tree and falls back from tiled to stacked', () => {
    const badTree = makeSplit(
      'left-right', makeLeaf('deleted'), makeLeaf(main.id), 0.5, asSplitId('gone'),
    )
    const current = state({
      mode: 'tiled',
      tabs: [main],
      mainTabId: main.id,
      focusedTabId: asTabId('deleted'),
      secondaryTree: badTree,
    })
    const repaired = repairWorkspaceState(current)
    expect(repaired.secondaryTree).toBeNull()
    expect(repaired.mode).toBe('stacked')
    expect(repaired.mainTabId).toBe(main.id)
    expect(repaired.focusedTabId).toBe(main.id)
    expect(validateWorkspace(repaired).ok).toBe(true)
  })

  it('rejects malformed split geometry that survives stale-leaf repair', () => {
    const valid = makeSplit(
      'left-right', makeLeaf(secondary.id), makeLeaf(parked.id), 0.5, asSplitId('split'),
    )
    const current = { ...tiledState(), secondaryTree: { ...valid, ratio: Number.NaN } }
    // The corrupt split survives unchanged. If repair prunes a stale leaf below
    // it, rewritePath currently rebuilds the ancestor and clamps its ratio.
    // This assertion must not be read as a universal fail-closed guarantee.
    expect(() => repairWorkspaceState(current)).toThrow(
      /workspace secondaryTree invariant violation: invalid ratio NaN/,
    )
    expect(Number.isNaN(current.secondaryTree.ratio)).toBe(true)
  })

  it('keeps a valid Main that is not the first tab and repairs only the field that is wrong', () => {
    const notFirst = state({ tabs: [secondary, main], mainTabId: main.id, focusedTabId: main.id })
    expect(repairWorkspaceState(notFirst)).toBe(notFirst)
    const missingMain = state({ tabs: [main, secondary], mainTabId: null, focusedTabId: main.id })
    expect(repairWorkspaceState(missingMain)).toMatchObject({ mainTabId: main.id, focusedTabId: main.id })
    const emptyTiled = state({ tabs: [main], mode: 'tiled', mainTabId: main.id, focusedTabId: main.id })
    expect(repairWorkspaceState(emptyTiled)).toMatchObject({ mode: 'stacked', focusedTabId: main.id })
  })

  it('joins every remaining tree error in the repair failure', () => {
    const broken = { ...makeSplit('left-right', makeLeaf(secondary.id), makeLeaf(parked.id), 0.5, asSplitId('s')), axis: 'diagonal', ratio: 2 }
    const current = { ...tiledState(), secondaryTree: broken as unknown as WorkspacePaneNode }
    expect(() => repairWorkspaceState(current)).toThrow(
      'workspace secondaryTree invariant violation: invalid axis diagonal at root; invalid ratio 2 at root',
    )
  })

  it('keeps the exact state reference when all structural invariants already hold', () => {
    const current = tiledState()
    freezeDeep(current)
    expect(validateWorkspace(current)).toEqual({ ok: true, errors: [] })
    expect(repairWorkspaceState(current)).toBe(current)
    expect(repairWorkspaceState(repairWorkspaceState(current))).toBe(current)
  })

  it('copies nested trees and tab histories without aliasing original state', () => {
    const longHistory = { ...main, history: ['#/folders', '#/works/W1'], historyIndex: 1 }
    const tertiary = tab('tertiary')
    const current = state({
      tabs: [longHistory, secondary, parked, tertiary],
      mainTabId: main.id,
      focusedTabId: secondary.id,
      mode: 'tiled',
      secondaryTree: makeSplit(
        'top-bottom',
        makeLeaf(secondary.id),
        makeSplit(
          'left-right', makeLeaf(parked.id), makeLeaf(tertiary.id), 0.65, asSplitId('inner'),
        ),
        0.3,
        asSplitId('outer'),
      ),
    })
    freezeDeep(current)
    const snap = workspaceSnapshot(current)
    expect(snap).toEqual(current)
    expect(snap).not.toBe(current)
    expect(snap.tabs).not.toBe(current.tabs)
    expect(snap.tabs[0]).not.toBe(current.tabs[0])
    expect(snap.tabs[0].history).not.toBe(current.tabs[0].history)
    expect(snap.secondaryTree).not.toBe(current.secondaryTree)
    expect(snap.secondaryTree?.type).toBe('split')
    if (snap.secondaryTree?.type !== 'split' || current.secondaryTree?.type !== 'split') {
      throw new Error('test requires a nested Secondary split')
    }
    expect(snap.secondaryTree.first).not.toBe(current.secondaryTree.first)
    expect(snap.secondaryTree.second).not.toBe(current.secondaryTree.second)
    const copiedInner = snap.secondaryTree.second
    const sourceInner = current.secondaryTree.second
    if (copiedInner.type !== 'split' || sourceInner.type !== 'split') {
      throw new Error('test requires a second-level Secondary split')
    }
    expect(copiedInner.first).not.toBe(sourceInner.first)
    expect(copiedInner.second).not.toBe(sourceInner.second)
    ;(snap.tabs[0].history as string[]).push('#/unsaved')
    expect(current.tabs[0].history).toEqual(['#/folders', '#/works/W1'])
    expect(workspaceSnapshot(current)).toEqual(current)
  })

  it('rejects duplicate tabs, impossible ratios, and excess Secondary leaves', () => {
    const current = tiledState()
    const duplicate = validateWorkspace({ ...current, tabs: [...current.tabs, main] })
    expect(duplicate.ok).toBe(false)
    expect(duplicate.errors).toContain('duplicate tab id ' + main.id)

    const badRatio = validateWorkspace({ ...current, mainSplitRatio: Number.POSITIVE_INFINITY })
    expect(badRatio.ok).toBe(false)
    expect(badRatio.errors.some((error) => error.includes('invalid mainSplitRatio'))).toBe(true)

    const ids = Array.from({ length: MAX_SECONDARY_LEAVES + 1 }, (_, i) => 'leaf-' + i)
    const overflow = ids.slice(1).reduce<WorkspacePaneNode>(
      (tree, id, i) => makeSplit('left-right', tree, makeLeaf(id), 0.5, asSplitId('over-' + i)),
      makeLeaf(ids[0]),
    )
    const tooMany = validateWorkspace(state({
      tabs: [main, ...ids.map((id) => tab(id))],
      mainTabId: main.id,
      focusedTabId: main.id,
      mode: 'tiled',
      secondaryTree: overflow,
    }))
    expect(tooMany.ok).toBe(false)
    expect(tooMany.errors).toContain('pane cap exceeded ' + ids.length)
  })
})

describe('workspace split geometry during repair (#672)', () => {
  const main = tab('main', '#/folders')
  const a = tab('a')
  const b = tab('b')

  function withStaleLeaf(rootRatio: number): WorkspaceState {
    const inner = makeSplit(
      'top-bottom', makeLeaf(a.id), makeLeaf('deleted'), 0.4, asSplitId('inner'),
    )
    const outer = makeSplit('left-right', inner, makeLeaf(b.id), 0.63, asSplitId('outer'))
    return state({
      tabs: [main, a, b],
      mode: 'tiled',
      mainTabId: main.id,
      focusedTabId: a.id,
      secondaryTree: { ...outer, ratio: rootRatio },
    })
  }

  it('rejects malformed surviving ancestors even when a stale child is pruned', () => {
    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, -0.2, 1.2]) {
      const current = withStaleLeaf(invalid)
      freezeDeep(current)
      // The old rewritePath rebuilt the outer split via makeSplit and clamped
      // these invalid ratios to a valid value during unrelated leaf cleanup.
      expect(() => repairWorkspaceState(current)).toThrow(
        /workspace secondaryTree invariant violation: invalid ratio/,
      )
      expect(current.secondaryTree?.type).toBe('split')
      if (current.secondaryTree?.type === 'split') {
        expect(Object.is(current.secondaryTree.ratio, invalid)).toBe(true)
      }
    }
  })

  it('preserves valid ancestor geometry and untouched input while repairing leaves', () => {
    const current = withStaleLeaf(0.63)
    freezeDeep(current)
    const fixed = repairWorkspaceState(current)
    expect(collectLeafTabIds(fixed.secondaryTree)).toEqual([a.id, b.id])
    expect(fixed.secondaryTree).toMatchObject({
      type: 'split', id: 'outer', axis: 'left-right', ratio: 0.63,
      first: { type: 'leaf', tabId: a.id },
      second: { type: 'leaf', tabId: b.id },
    })
    expect(validateWorkspace(fixed).ok).toBe(true)
    expect(repairWorkspaceState(fixed)).toBe(fixed)
    expect(collectLeafTabIds(current.secondaryTree)).toEqual([a.id, 'deleted', b.id])
  })

  it('retains intentional ratio clamping on construction and explicit resize', () => {
    const split = makeSplit(
      'left-right', makeLeaf(a.id), makeLeaf(b.id), Number.NaN, asSplitId('resize'),
    )
    expect(split.ratio).toBe(0.5)
    const resized = setSplitRatio(split, 'resize', Number.POSITIVE_INFINITY)
    expect(resized).toMatchObject({ type: 'split', ratio: 0.5 })
    const clamped = setSplitRatio(split, 'resize', 1.4)
    expect(clamped).toMatchObject({ type: 'split', ratio: 1 })
    expect(split.ratio).toBe(0.5)
    expect(validateTree(clamped).ok).toBe(true)
  })
})
