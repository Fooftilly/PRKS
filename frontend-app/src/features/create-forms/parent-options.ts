import { nameFilterKey, nameRank } from '../name-filter'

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

/** Keep catalogue order within each tier and apply the display limit after ranking.
 * Titles repeat under different parents, so the picked row leads: Enter keeps it. */
export function parentOptions<T extends HierarchyRow>(
  rows: readonly T[],
  query: string,
  nameOf: (row: T) => string,
  { limit = 80, pickedId }: { limit?: number; pickedId?: string } = {},
): ParentOption<T>[] {
  const needle = query.trim() ? nameFilterKey(query) : ''
  const byId = new Map(rows.map(row => [row.id, row]))
  const tiers: ParentOption<T>[][] = [[], [], [], []]
  let picked: ParentOption<T> | undefined
  for (const item of rows) {
    const name = nameOf(item)
    const path = ancestorPath(item, byId, nameOf)
    const option = { item, name, path }
    const rank = needle ? nameRank(nameFilterKey(name), needle) : 0
    const tier = rank < 3 ? rank : path && nameFilterKey(`${path} → ${name}`).includes(needle) ? 3 : -1
    if (tier < 0) continue
    if (pickedId && item.id === pickedId) picked = option
    else if (tiers[0].length < limit) tiers[tier].push(option)
  }
  return (picked ? [picked, ...tiers.flat()] : tiers.flat()).slice(0, limit)
}
