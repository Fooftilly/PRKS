import { nameFilterKey } from '../features/name-filter'

/** Keep the directory order within each group, including all secondary hits. */
export function rankNames<T extends { readonly name: string }>(matches: T[], query: string): T[] {
  const key = nameFilterKey(query)
  if (!key || matches.length < 2) return matches
  const exact: T[] = []
  const prefix: T[] = []
  const inside: T[] = []
  const secondary: T[] = []
  for (const item of matches) {
    const name = nameFilterKey(item.name)
    if (name === key) exact.push(item)
    else if (name.startsWith(key)) prefix.push(item)
    else if (name.includes(key)) inside.push(item)
    else secondary.push(item)
  }
  return exact.concat(prefix, inside, secondary)
}
