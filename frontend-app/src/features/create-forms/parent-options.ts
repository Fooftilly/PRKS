interface HierarchyRow {
  id?: string
  parent_id?: string | null
}

export interface ParentOption<T> {
  item: T
  name: string
  path: string
}

export function ancestorPath<T extends HierarchyRow>(
  item: T,
  byId: ReadonlyMap<string | undefined, T>,
  nameOf: (row: T) => string,
): string {
  const seen = new Set([item.id])
  const parents: string[] = []
  let id = item.parent_id
  while (id && !seen.has(id)) {
    const parent = byId.get(id)
    if (!parent) break
    seen.add(id)
    parents.push(nameOf(parent))
    id = parent.parent_id
  }
  return parents.reverse().join(' → ')
}

/** Keep catalogue order within each tier and apply the display limit after ranking. */
export function parentOptions<T extends HierarchyRow>(
  rows: readonly T[],
  query: string,
  nameOf: (row: T) => string,
  limit = 80,
): ParentOption<T>[] {
  const needle = query.trim().toLowerCase()
  const byId = new Map(rows.map(row => [row.id, row]))
  const tiers: ParentOption<T>[][] = [[], [], [], []]
  for (const item of rows) {
    const name = nameOf(item)
    const key = name.trim().toLowerCase()
    const path = ancestorPath(item, byId, nameOf)
    const option = { item, name, path }
    if (!needle || key === needle) tiers[0].push(option)
    else if (key.startsWith(needle)) tiers[1].push(option)
    else if (key.includes(needle)) tiers[2].push(option)
    else if (path && `${name} (${path} → ${name})`.toLowerCase().includes(needle)) tiers[3].push(option)
    if (tiers[0].length === limit) break
  }
  return tiers.flat().slice(0, limit)
}
