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
