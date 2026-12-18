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
