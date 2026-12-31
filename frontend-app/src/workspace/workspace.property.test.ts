/** Bounded generated invariants for canonical workspace state (#854).
 *
 * These use only pure transforms: no DOM, random browser clicking, or second
 * workspace model. Vitest's failure output includes fast-check seed/path so
 * a minimized counterexample can be reproduced with fc.assert(..., { seed, path }).
 */
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { validateWorkspace } from './invariants'
import { workspaceSnapshot } from './snapshot'
import { planReorder } from './transitions'
import {
  collectLeafTabIds,
  makeLeaf,
  moveLeafRelativeToTarget,
  normalizeTree,
  removeLeaf,
  splitLeaf,
  validateTree,
  type SplitIdFactory,
} from './tree'
import { asSplitId, asTabId, type WorkspacePaneNode, type WorkspaceState, type WorkspaceTab } from './types'

const LIMIT = { numRuns: 30 }
const distinctIds = fc.uniqueArray(fc.integer({ min: 2, max: 50 }), { minLength: 2, maxLength: 6 })
const steps = fc.array(
  fc.record({
    from: fc.nat({ max: 30 }),
    to: fc.nat({ max: 30 }),
    vertical: fc.boolean(),
    first: fc.boolean(),
  }),
  { maxLength: 8 },
)

function idsFactory(): SplitIdFactory {
  let next = 0
  return () => asSplitId('generated-split-' + ++next)
}

function buildTree(numbers: readonly number[], next: SplitIdFactory): WorkspacePaneNode {
  let tree: WorkspacePaneNode | null = makeLeaf('tab-' + numbers[0])
  for (let i = 1; i < numbers.length; i++) {
    tree = splitLeaf(tree, 'tab-' + numbers[i - 1], {
      newTabId: 'tab-' + numbers[i],
      axis: i % 2 ? 'left-right' : 'top-bottom',
      placement: i % 3 ? 'first' : 'second',
    }, next)
  }
  if (tree === null) throw new Error('Generated tree unexpectedly empty')
  return tree
}

function leafIds(numbers: readonly number[]): string[] {
  return numbers.map((value) => 'tab-' + value).sort()
}

function tab(number: number): WorkspaceTab {
  const id = asTabId('tab-' + number)
  const route = '#/works/W-' + number
  return { id, route, title: 'Work ' + number, icon: 'file', history: [route], historyIndex: 0 }
}

/** Every tree node must be copied, not only the root. */
function treeReferences(node: WorkspacePaneNode | null): object[] {
  if (!node) return []
  if (node.type === 'leaf') return [node]
  return [node, ...treeReferences(node.first), ...treeReferences(node.second)]
}

describe('fast-check workspace invariant pilot', () => {
  it('preserves unique Secondary leaves through bounded move sequences', async () => {
    await fc.assert(
      fc.property(distinctIds, steps, (numbers, moves) => {
        const next = idsFactory()
        const all = numbers.map((number) => 'tab-' + number)
        const expected = leafIds(numbers)
        let tree: WorkspacePaneNode | null = buildTree(numbers, next)
        expect(validateTree(tree).ok).toBe(true)
        for (const move of moves) {
          const source = all[move.from % all.length]
          const target = all[move.to % all.length]
          const original = tree
          tree = moveLeafRelativeToTarget(tree, source, target, {
            axis: move.vertical ? 'top-bottom' : 'left-right',
            placement: move.first ? 'first' : 'second',
          }, next)
          expect(validateTree(tree).errors).toEqual([])
          expect(collectLeafTabIds(tree).sort()).toEqual(expected)
          if (source === target) expect(tree).toBe(original)
        }
      }),
      LIMIT,
    )
  })

  it('removing leaves never removes unrelated tabs or leaves empty split nodes', async () => {
    await fc.assert(
      fc.property(
        distinctIds,
        fc.array(fc.nat({ max: 30 }), { maxLength: 12 }),
        (numbers, removals) => {
          const all = numbers.map((number) => 'tab-' + number)
          const expected = new Set(all)
          let tree: WorkspacePaneNode | null = buildTree(numbers, idsFactory())
          for (const index of removals) {
            const removed = all[index % all.length]
            expected.delete(removed)
            const removedTree = removeLeaf(tree, removed)
            // Validate *before* normalization; it must not conceal a broken
            // collapse in removeLeaf (e.g. a split with a missing child).
            expect(validateTree(removedTree).errors).toEqual([])
            tree = normalizeTree(removedTree)
            expect(collectLeafTabIds(tree).sort()).toEqual([...expected].sort())
          }
          // Clean up in a snapshot order, checking that *each* deletion
          // preserves all other leaves. An unrelated leaf lost during this
          // phase must fail immediately, not be hidden by the final null.
          for (const remaining of [...expected]) {
            const removedTree = removeLeaf(tree, remaining)
            expected.delete(remaining)
            expect(validateTree(removedTree).errors).toEqual([])
            expect(collectLeafTabIds(removedTree).sort()).toEqual([...expected].sort())
            tree = normalizeTree(removedTree)
            expect(collectLeafTabIds(tree).sort()).toEqual([...expected].sort())
          }
          expect(expected.size).toBe(0)
          expect(tree).toBeNull()
        },
      ),
      LIMIT,
    )
  })

  it('tab reordering preserves Main, focus, tab identity and the Secondary tree', async () => {
    await fc.assert(
      fc.property(
        distinctIds,
        fc.nat({ max: 30 }),
        fc.nat({ max: 30 }),
        fc.boolean(),
        (numbers, fromIndex, beforeIndex, moveToEnd) => {
          const tabs = numbers.map(tab)
          const originalTabs = [...tabs] // independent pre-state; not mutated by the transition
          const main = tabs[0].id
          const focused = tabs[1].id // deliberately non-Main in a tiled workspace
          // Limit visible Secondary leaves to the domain cap (3); others stay parked.
          const secondaryTree = buildTree(numbers.slice(1, 4), idsFactory())
          const original: WorkspaceState = {
            version: 1,
            mode: 'tiled',
            tabs,
            mainTabId: main,
            focusedTabId: focused,
            secondaryTree,
            mainSplitRatio: 0.58,
          }
          expect(validateWorkspace(original).errors).toEqual([])
          const beforeState = JSON.stringify(original)
          const selected = tabs[fromIndex % tabs.length].id
          const before = moveToEnd ? null : tabs[beforeIndex % tabs.length].id
          const result = planReorder(original, selected, before)
          // Snapshot *before* the operation, so mutating original.tabs fails.
          expect(JSON.stringify(original)).toBe(beforeState)
          if (selected === before) {
            expect(result.ok).toBe(false)
            expect(result.state).toBe(original)
            return
          }
          expect(result.ok).toBe(true)
          expect(validateWorkspace(result.state).errors).toEqual([])
          expect(result.state.mode).toBe('tiled')
          expect(result.state.mainTabId).toBe(main)
          expect(result.state.focusedTabId).toBe(focused)
          expect(result.state.secondaryTree).toBe(secondaryTree)
          expect(result.state.tabs).toHaveLength(tabs.length)
          expect(new Set(result.state.tabs.map((item) => item.id))).toEqual(new Set(originalTabs.map((item) => item.id)))
          const expected = originalTabs.filter((item) => item.id !== selected)
          const insertion = before === null ? expected.length : expected.findIndex((item) => item.id === before)
          const moved = originalTabs.find((item) => item.id === selected)
          if (!moved) throw new Error('Generated selected tab missing from original snapshot')
          expected.splice(insertion, 0, moved)
          expect(result.state.tabs).toEqual(expected)
          expect(original.tabs).toEqual(originalTabs)
        },
      ),
      LIMIT,
    )
  })
  it('snapshots detach tab histories and every Secondary tree node', async () => {
    await fc.assert(
      fc.property(
        distinctIds,
        fc.array(fc.string({ maxLength: 20 }), { minLength: 1, maxLength: 4 }),
        fc.boolean(),
        (numbers, extraHistory, tiled) => {
          const tabs = numbers.map((number) => {
            const item = tab(number)
            return { ...item, history: [item.route, ...extraHistory], historyIndex: 0 }
          })
          const tree = buildTree(numbers.slice(1, 4), idsFactory())
          const original: WorkspaceState = {
            version: 1,
            mode: tiled ? 'tiled' : 'stacked',
            tabs,
            mainTabId: tabs[0].id,
            focusedTabId: tiled ? tabs[1].id : tabs[0].id,
            secondaryTree: tree,
            mainSplitRatio: 0.58,
          }
          expect(validateWorkspace(original).errors).toEqual([])
          const originalJson = JSON.stringify(original)
          const copy = workspaceSnapshot(original)
          expect(copy).toEqual(original)
          expect(copy).not.toBe(original)
          expect(copy.tabs).not.toBe(original.tabs)
          for (let i = 0; i < tabs.length; i++) {
            expect(copy.tabs[i]).not.toBe(original.tabs[i])
            expect(copy.tabs[i].history).not.toBe(original.tabs[i].history)
          }
          const originalNodes = new Set(treeReferences(original.secondaryTree))
          const copiedNodes = treeReferences(copy.secondaryTree)
          expect(copiedNodes).toHaveLength(originalNodes.size)
          for (const node of copiedNodes) expect(originalNodes.has(node)).toBe(false)

          // Repeated snapshots preserve canonical values without sharing state.
          const again = workspaceSnapshot(copy)
          expect(again).toEqual(original)
          expect(again.tabs[0].history).not.toBe(copy.tabs[0].history)
          expect(again.secondaryTree).not.toBe(copy.secondaryTree)

          // Mutating the exported snapshot must not affect the live workspace.
          ;(copy.tabs[0].history as string[]).push('#/detached-snapshot')
          if (copy.secondaryTree?.type === 'split') {
            (copy.secondaryTree as { ratio: number }).ratio = 0.123
          } else if (copy.secondaryTree?.type === 'leaf') {
            (copy.secondaryTree as { tabId: string }).tabId = 'tab-detached-snapshot'
          }
          expect(JSON.stringify(original)).toBe(originalJson)
          expect(workspaceSnapshot(original)).toEqual(original)
        },
      ),
      LIMIT,
    )
  })

})
