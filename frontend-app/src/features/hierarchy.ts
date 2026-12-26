export interface Hierarchy<Row> {
  /** The parent a tree shows each row under, or '' for a root. */
  readonly parentOf: ReadonlyMap<string, string>
  /** Rows by the parent they are shown under, in the order given. */
  readonly childrenOf: ReadonlyMap<string, readonly Row[]>
}

/**
 * Places every row exactly once, so a tree walk ends and leaves nothing out.
 * Edits that wait on this device can name a parent that is not listed, or
 * move rows under each other. Those rows are roots until the server decides;
 * what is under them stays under them.
 */
export function placeInHierarchy<Row extends { readonly id: string }>(
  rows: readonly Row[],
  statedParent: (row: Row) => string,
): Hierarchy<Row> {
  const stated = new Map(rows.map((row) => [row.id, statedParent(row)]))
  const parentOf = new Map<string, string>()
  for (const row of rows) {
    const path: string[] = []
    let id = row.id
    while (stated.has(id) && !parentOf.has(id)) {
      parentOf.set(id, '')
      path.push(id)
      id = stated.get(id) ?? ''
    }
    // Ending inside this path means a loop from there on: its rows stay roots.
    const loop = path.indexOf(id)
    const placed = loop < 0 ? path : path.slice(0, loop)
    for (const child of placed) {
      const parent = stated.get(child) ?? ''
      if (stated.has(parent)) parentOf.set(child, parent)
    }
  }
  const childrenOf = new Map<string, Row[]>()
  for (const row of rows) {
    const parent = parentOf.get(row.id) ?? ''
    const siblings = childrenOf.get(parent)
    if (siblings) siblings.push(row)
    else childrenOf.set(parent, [row])
  }
  return { parentOf, childrenOf }
}

/** Each match with everything above and below it. */
export function hierarchyAround(
  matches: readonly string[],
  hierarchy: Hierarchy<{ readonly id: string }>,
): Set<string> {
  const shown = new Set<string>()
  const below = [...matches]
  const walked = new Set<string>()
  for (let id = below.pop(); id !== undefined; id = below.pop()) {
    if (walked.has(id)) continue
    walked.add(id)
    shown.add(id)
    for (const child of hierarchy.childrenOf.get(id) ?? []) below.push(child.id)
  }
  for (const match of matches) {
    for (let id = hierarchy.parentOf.get(match); id && !shown.has(id); id = hierarchy.parentOf.get(id)) shown.add(id)
  }
  return shown
}
