import axe from 'axe-core'

/**
 * Test-only: run the named axe rules on `root` and return the violating rule
 * ids with each failing node's target. jsdom has no layout, so only rules that
 * read the DOM and ARIA tree give a real answer here; color contrast stays
 * with the browser axe scan.
 */
export async function axeViolations(root: Element, rules: readonly string[]): Promise<string[]> {
  const result = await axe.run(root, { runOnly: { type: 'rule', values: [...rules] } })
  return result.violations.flatMap((rule) =>
    rule.nodes.map((node) => rule.id + ' ' + String(node.target[0] ?? '')),
  )
}
