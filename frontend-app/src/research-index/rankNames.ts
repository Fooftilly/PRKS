import { nameFilterKey, nameRank } from '../features/name-filter'

/** Keep the directory order within each group, including all secondary hits. */
export function rankNames<T extends { readonly name: string }>(matches: T[], query: string): T[] {
  const needle = nameFilterKey(query)
  if (!needle || matches.length < 2) return matches
  const tiers: T[][] = [[], [], [], []]
  for (const item of matches) tiers[nameRank(nameFilterKey(item.name), needle)].push(item)
  return tiers.flat()
}
