import { nameFilterKey } from '../name-filter'
import type { ConceptIndexItem } from './types'

/** Normalize a Concept index search query (lowercase, trimmed). */
export function normalizeConceptSearchQuery(query: string | null | undefined): string {
  return String(query == null ? '' : query)
    .trim()
    .toLowerCase()
}

/** Client-side match over an already-loaded effective index row. No network. */
export function matchConceptIndexItem(item: ConceptIndexItem, query: string): boolean {
  return matchedConceptAlias(item, query) !== undefined
}

// An empty string means the visible title or parent already explains the hit.
export function matchedConceptAlias(item: ConceptIndexItem, query: string): string | undefined {
  if (!query) return ''
  const key = nameFilterKey(query)
  if (!key || nameFilterKey(item.name).includes(key)
    || item.parents.some(parent => nameFilterKey(parent.name).includes(key))) return ''
  return item.aliases.find(alias => nameFilterKey(alias).includes(key))
}

export function filterConceptIndexItems(
  items: readonly ConceptIndexItem[],
  query: string | null | undefined,
): ConceptIndexItem[] {
  const q = normalizeConceptSearchQuery(query)
  if (!q) return items.slice()
  return items.filter((item) => matchConceptIndexItem(item, q))
}
