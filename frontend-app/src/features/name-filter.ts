export interface IndexedName {
  readonly id: string
  readonly nameKey: string
  readonly aliasKeys: readonly string[]
  readonly aliases: readonly string[]
  readonly spelled: (query: string) => boolean
}

/** Accents, case and spacing do not count. Different names can share a key. */
export function nameFilterKey(value: string): string {
  return window.prksNameFilterKey(value)
}

/** Compare two filter keys: "đ" is the same as "d" and as "dj". */
export function keyHas(key: string, needle: string): boolean {
  return window.prksKeyHas(key, needle)
}

export function keyStarts(key: string, needle: string): boolean {
  return window.prksKeyStarts(key, needle)
}

export function keyIs(key: string, needle: string): boolean {
  return window.prksKeyIs(key, needle)
}

/** Whether two texts are one name to the server, which keeps "Skola" apart from "Škola". */
export function sameSpelling(a: string, b: string): boolean {
  return window.prksSameSpelling(a, b)
}

/** 0: the same words in any order. 1: with other accents. 2 or 3: one or two wrong letters. Infinity: another name. */
export function nameDistance(name: string, query: string): number {
  return window.prksNameDistance(name, query)
}

/** Whether every word typed is in the name, in any order. */
export function nameHasWords(name: string, query: string): boolean {
  return window.prksNameHasWords(name, query)
}

/** Whether a filter finds a record by its texts: one has the query as typed, or together they have its words. */
export function textsMatch(texts: readonly string[], query: string): boolean {
  return window.prksTextsMatch(texts, query)
}

/** Whether a filter finds a name (or its key): as typed, or with the words in another order. */
export function nameMatches(name: string, query: string): boolean {
  return window.prksNameMatches(name, query)
}

/** The rows with a name close to the one typed, nearest first. */
export function similarNames<T>(rows: readonly T[], query: string, namesOf: (row: T) => readonly string[]): T[] {
  return window.prksSimilarNames(rows, query, namesOf)
}

/** Matched rows with the names spelled as typed first. */
export function spelledFirst<T>(rows: T[], query: string, nameOf: (row: T) => string): T[] {
  return window.prksSpelledFirst(rows, query, nameOf)
}

export function indexName(name: string, aliases: readonly string[]) {
  return {
    nameKey: nameFilterKey(name),
    aliasKeys: aliases.map(nameFilterKey),
    spelled: (query: string) => [name, ...aliases].some(text => sameSpelling(text, query)),
  }
}

/** Exact name, name prefix, other name hit, then a hit elsewhere in the record. */
export function nameRank(nameKey: string, needle: string): number {
  if (keyIs(nameKey, needle)) return 0
  if (keyStarts(nameKey, needle)) return 1
  return nameMatches(nameKey, needle) ? 2 : 3
}

/** Match the loaded directory in server order. Explain hits on alternate spellings. */
export function filterNames<Row extends IndexedName>(rows: readonly Row[], query: string, excludeId?: string) {
  const needle = nameFilterKey(query)
  const matches: { row: Row; matchedAlias?: string }[] = []
  for (const row of rows) {
    if (row.id === excludeId) continue
    if (!needle || keyHas(row.nameKey, needle)) {
      matches.push({ row })
      continue
    }
    const index = row.aliasKeys.findIndex(key => keyHas(key, needle))
    if (index !== -1) matches.push({ row, matchedAlias: row.aliases[index] })
  }
  return { needle, matches }
}

/** Only aliases identify the same record. A playlist description, for example,
 * should never win an exact-name shortcut. Keep ties in the directory's order. */
export function directoryMatches<Row extends IndexedName>(rows: readonly Row[], query: string, excludeId?: string) {
  const { needle, matches } = filterNames(rows, query, excludeId)
  if (!needle) return { needle, matches, target: undefined }

  const tiers: (typeof matches)[] = [[], [], []]
  for (const match of matches) {
    const { row } = match
    const name = nameRank(row.nameKey, needle)
    const aliasRanks = row.aliasKeys.map(key => nameRank(key, needle))
    const alias = Math.min(3, ...aliasRanks)
    if (name <= alias) tiers[name].push({ row })
    else if (alias < 2) tiers[alias].push({ row, matchedAlias: row.aliases[aliasRanks.indexOf(alias)] })
    else tiers[2].push(match)
  }

  const [exact, ...rest] = tiers
  const spelled = exact.filter(match => match.row.spelled(query))
  const ranked = [...spelled, ...exact.filter(match => !spelled.includes(match)), ...rest.flat()]
  const target = [spelled, exact, matches].find(tier => tier.length === 1)?.[0].row
  return { needle, matches: ranked, target }
}
