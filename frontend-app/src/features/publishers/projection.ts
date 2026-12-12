import { t } from '../../i18n'
import type { PublisherInUse } from '../../api/publishers'

/**
 * Publisher rows for `#/publishers`. Order is the server's (name,
 * case-insensitive). The typed client has already checked the wire shape.
 */

export interface PublisherRow {
  readonly id: string
  readonly name: string
  readonly workCount: number
  readonly aliases: readonly string[]
  readonly stats: string
  readonly searchHash: string
  readonly encodedName: string
}

export function publisherStatsLabel(workCount: number, aliasCount: number): string {
  const files = t('publishers.files', { count: workCount })
  if (!aliasCount) return files
  return t('publishers.stats', { files, aliases: t('publishers.aliasCount', { count: aliasCount }) })
}

export function publisherSearchHash(name: string): string {
  return `#/search?publisher=${encodeURIComponent(name)}`
}

export function publisherRows(publishers: readonly PublisherInUse[]): PublisherRow[] {
  return publishers.map((publisher) => ({
    id: publisher.id,
    name: publisher.name,
    workCount: publisher.work_count,
    aliases: publisher.aliases,
    stats: publisherStatsLabel(publisher.work_count, publisher.aliases.length),
    searchHash: publisherSearchHash(publisher.name),
    encodedName: encodeURIComponent(publisher.name),
  }))
}

/** Match the loaded directory in server order. Explain hits on alternate spellings. */
export function filterPublishers(rows: readonly PublisherRow[], query: string) {
  const needle = query.trim().toLowerCase()
  const matches: { row: PublisherRow; matchedAlias?: string }[] = []
  for (const row of rows) {
    if (!needle || row.name.toLowerCase().includes(needle)) {
      matches.push({ row })
      continue
    }
    const matchedAlias = row.aliases.find(alias => alias.toLowerCase().includes(needle))
    if (matchedAlias) matches.push({ row, matchedAlias })
  }
  return matches
}
