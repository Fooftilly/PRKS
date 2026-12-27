import { nameFilterKey, sameSpelling } from '../../name-filter'

/** Rank already-matched choices before any display limit. Enter picks the first,
 * so the spelling typed comes before the same name with other accents. Preserve
 * catalogue order within each tier, including biography and other secondary matches. */
export function rankOptions<T>(
  matches: readonly T[],
  query: string,
  nameOf: (item: T) => string,
  aliasesOf: (item: T) => readonly string[] = () => [],
): T[] {
  const key = nameFilterKey(query.trim())
  if (!key) return [...matches]
  const tiers: T[][] = [[], [], [], [], [], [], []]
  for (const item of matches) {
    const name = nameFilterKey(nameOf(item))
    const exactAliases = aliasesOf(item).filter(alias => nameFilterKey(alias) === key)
    if (sameSpelling(nameOf(item), query)) tiers[0].push(item)
    else if (exactAliases.some(alias => sameSpelling(alias, query))) tiers[1].push(item)
    else if (name === key) tiers[2].push(item)
    else if (exactAliases.length) tiers[3].push(item)
    else if (name.startsWith(key)) tiers[4].push(item)
    else if (name.includes(key)) tiers[5].push(item)
    else tiers[6].push(item)
  }
  return tiers.flat()
}
