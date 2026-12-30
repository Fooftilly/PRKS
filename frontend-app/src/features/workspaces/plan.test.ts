import { expect, it } from 'vitest'
import { planPanes, planText } from './plan'

it('calls a pane with a free Note notes, not a list', () => {
  const layout = {
    tabs: [{ id: 'a', route: `#/notes/N-${'1'.repeat(32)}` }], mainTabId: 'a', mode: 'single', secondaryTree: null, mainSplitRatio: 0.5,
  } as unknown as Parameters<typeof planText>[0]
  expect(planText(layout)).toBe('Notes')
  expect(planPanes(layout).map(({ sign }) => sign)).toEqual(['notes'])
})
