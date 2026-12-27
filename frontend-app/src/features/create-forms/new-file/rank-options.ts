import { keyHas, keyIs, keyStarts, nameDistance, nameFilterKey, nameHasWords, sameSpelling, similarNames } from '../../name-filter'

const SIMILAR_LIMIT = 5
/** The tiers whose names can differ from the typed one in accents alone. */
const FOLDED_TIERS = new Set([2, 3, 5])

/** Rank already-matched choices before any display limit. Enter picks the first,
 * so the spelling typed comes before the same name with other accents. Preserve
 * catalogue order within each tier, including biography and other secondary matches. */
export function rankOptions<T>(
  matches: readonly T[],
  query: string,
  nameOf: (item: T) => string,
  aliasesOf: (item: T) => readonly string[] = () => [],
): T[] {
  return rankTiers(matches, query, nameOf, aliasesOf).flat()
}

/**
 * The same order, with the names a typing mistake could mean. They come
 * before a hit elsewhere in a record, and only when no name matches.
 */
export function rankWithSimilar<T>(
  all: readonly T[],
  matches: readonly T[],
  query: string,
  nameOf: (item: T) => string,
  aliasesOf: (item: T) => readonly string[] = () => [],
): { item: T; similar: boolean }[] {
  const tiers = rankTiers(matches, query, nameOf, aliasesOf)
  const secondary = tiers.pop() ?? []
  const named = tiers.flat()
  const namesOf = (item: T) => [nameOf(item), ...aliasesOf(item)]
  const similar = named.length || !query.trim() ? [] : similarNames(all, query, namesOf).slice(0, SIMILAR_LIMIT)
  return [
    ...tiers.flatMap((tier, at) => tier.map(item => ({
      item,
      similar: FOLDED_TIERS.has(at) && Math.min(...namesOf(item).map(name => nameDistance(name, query))) === 1,
    }))),
    ...similar.map(item => ({ item, similar: true })),
    ...secondary.filter(item => !similar.includes(item)).map(item => ({ item, similar: false })),
  ]
}

/** The last tier holds the hits outside the names. */
function rankTiers<T>(
  matches: readonly T[],
  query: string,
  nameOf: (item: T) => string,
  aliasesOf: (item: T) => readonly string[],
): T[][] {
  const key = nameFilterKey(query.trim())
  if (!key) return [[...matches], []]
  // The whole name in another word order ("Colic, Ana") comes before a part of a longer one.
  const distance = (item: T) => Math.min(...[nameOf(item), ...aliasesOf(item)].map(name => nameDistance(name, query)))
  const tiers: T[][] = [[], [], [], [], [], [], [], [], [], []]
  for (const item of matches) {
    const name = nameFilterKey(nameOf(item))
    const exactAliases = aliasesOf(item).filter(alias => keyIs(nameFilterKey(alias), key))
    if (sameSpelling(nameOf(item), query)) tiers[0].push(item)
    else if (exactAliases.some(alias => sameSpelling(alias, query))) tiers[1].push(item)
    else if (keyIs(name, key)) tiers[2].push(item)
    else if (exactAliases.length) tiers[3].push(item)
    else if (distance(item) === 0) tiers[4].push(item)
    else if (distance(item) === 1) tiers[5].push(item)
    else if (keyStarts(name, key)) tiers[6].push(item)
    else if (keyHas(name, key)) tiers[7].push(item)
    else if ([name, ...aliasesOf(item)].some(text => keyHas(nameFilterKey(text), key) || nameHasWords(text, query))) tiers[8].push(item)
    else tiers[9].push(item)
  }
  return tiers
}
