import { keyHas, nameFilterKey, nameRank, sameSpelling } from '../name-filter'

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

/** Rank names (same spelling, same name with other accents, prefix, contains), then full paths.
 * Keep input order within each tier. */
export function rankByNameThenPath<T>(
  rows: readonly T[],
  query: string,
  nameOf: (row: T) => string,
  pathOf: (row: T) => string,
  limit = Infinity,
): T[] {
  const needle = query.trim() ? nameFilterKey(query) : ''
  if (!needle) return rows.slice(0, limit)
  const tiers: T[][] = [[], [], [], [], []]
  for (const row of rows) {
    const name = nameOf(row)
    const rank = nameRank(nameFilterKey(name), needle)
    const path = pathOf(row)
    if (rank < 3) tiers[rank === 0 && sameSpelling(name, query) ? 0 : rank + 1].push(row)
    else if (path && keyHas(nameFilterKey(`${path} → ${name}`), needle)) tiers[4].push(row)
    if (tiers[0].length === limit) break
  }
  return tiers.flat().slice(0, limit)
}

/** Apply the display limit after ranking.
 * Titles repeat under different parents, so the picked row leads: Enter keeps it. */
export function parentOptions<T extends HierarchyRow>(
  rows: readonly T[],
  query: string,
  nameOf: (row: T) => string,
  { limit = 80, pickedId }: { limit?: number; pickedId?: string } = {},
): ParentOption<T>[] {
  const byId = new Map(rows.map(row => [row.id, row]))
  const options = rows.map(item => ({ item, name: nameOf(item), path: ancestorPath(item, byId, nameOf) }))
  const ranked = rankByNameThenPath(options, query, option => option.name, option => option.path)
  const picked = pickedId ? ranked.find(option => option.item.id === pickedId) : undefined
  return (picked ? [picked, ...ranked.filter(option => option !== picked)] : ranked).slice(0, limit)
}
