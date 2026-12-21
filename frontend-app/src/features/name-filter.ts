export interface IndexedName {
  readonly id: string
  readonly nameKey: string
  readonly aliasKeys: readonly string[]
  readonly aliases: readonly string[]
}

export function nameFilterKey(value: string): string {
  return window.prksNameFilterKey(value)
}

export function indexName(name: string, aliases: readonly string[]) {
  return { nameKey: nameFilterKey(name), aliasKeys: aliases.map(nameFilterKey) }
}

/** Exact name, name prefix, other name hit, then a hit elsewhere in the record. */
export function nameRank(nameKey: string, needle: string): number {
  if (nameKey === needle) return 0
  if (nameKey.startsWith(needle)) return 1
  return nameKey.includes(needle) ? 2 : 3
}

/** Match the loaded directory in server order. Explain hits on alternate spellings. */
export function filterNames<Row extends IndexedName>(rows: readonly Row[], query: string, excludeId?: string) {
  const needle = nameFilterKey(query)
  const matches: { row: Row; matchedAlias?: string }[] = []
  for (const row of rows) {
    if (row.id === excludeId) continue
    if (!needle || row.nameKey.includes(needle)) {
      matches.push({ row })
      continue
    }
    const index = row.aliasKeys.findIndex(key => key.includes(needle))
    if (index !== -1) matches.push({ row, matchedAlias: row.aliases[index] })
  }
  return { needle, matches }
}

/** Only aliases identify the same record. A playlist description, for example,
 * should never win an exact-name shortcut. Keep ties in the directory's order. */
export function directoryMatches<Row extends IndexedName>(rows: readonly Row[], query: string, excludeId?: string) {
  const { needle, matches } = filterNames(rows, query, excludeId)
  if (!needle) return { needle, matches, target: undefined }

  const exact: typeof matches = []
  const prefixes: typeof matches = []
  const partial: typeof matches = []
  for (const match of matches) {
    const { row } = match
    const alias = row.aliasKeys.indexOf(needle)
    if (row.nameKey === needle) exact.push({ row })
    else if (alias >= 0) exact.push({ row, matchedAlias: row.aliases[alias] })
    else if (row.nameKey.startsWith(needle)) prefixes.push({ row })
    else {
      const prefix = row.aliasKeys.findIndex(key => key.startsWith(needle))
      if (prefix >= 0) prefixes.push({ row, matchedAlias: row.aliases[prefix] })
      else partial.push(match)
    }
  }

  const target = exact.length === 1 ? exact[0].row : matches.length === 1 ? matches[0].row : undefined
  return { needle, matches: [...exact, ...prefixes, ...partial], target }
}
