import { nameFilterKey } from '../../name-filter'

/** Rank already-matched choices before any display limit. Preserve catalogue
 * order within each tier, including biography and other secondary matches. */
export function rankOptions<T>(
  matches: readonly T[],
  query: string,
  nameOf: (item: T) => string,
  exactAlias?: (item: T) => boolean,
): T[] {
  const key = nameFilterKey(query.trim())
  if (!key) return [...matches]
  const tiers: T[][] = [[], [], [], [], []]
  for (const item of matches) {
    const name = nameFilterKey(nameOf(item).trim())
    if (name === key) tiers[0].push(item)
    else if (exactAlias?.(item)) tiers[1].push(item)
    else if (name.startsWith(key)) tiers[2].push(item)
    else if (name.includes(key)) tiers[3].push(item)
    else tiers[4].push(item)
  }
  return tiers.flat()
}
