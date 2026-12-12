import { nameFilterKey } from '../name-filter'
import { matchingExcerpt } from '../../research-index/matchingExcerpt'
import type { PositionIndexItem } from './types'

/** Normalize a Position index search query (lowercase, trimmed). */
export function normalizePositionSearchQuery(query: string | null | undefined): string {
  return String(query == null ? '' : query)
    .trim()
    .toLowerCase()
}

/** Client-side match over an already-loaded effective index row. No network. */
export function matchPositionIndexItem(item: PositionIndexItem, query: string): boolean {
  const q = nameFilterKey(query)
  if (!q) return true
  if (nameFilterKey(item.name).includes(q)) return true
  return nameFilterKey(item.description).includes(q)
}

export function filterPositionIndexItems(
  items: readonly PositionIndexItem[],
  query: string | null | undefined,
): PositionIndexItem[] {
  const q = normalizePositionSearchQuery(query)
  if (!q) return items.slice()
  return items.filter((item) => matchPositionIndexItem(item, q))
}

/** Visible description excerpt. Matches the legacy 159-char clip plus ellipsis. */
export function positionDescriptionExcerpt(description: string | null | undefined, query = ''): string {
  const excerpt = String(description || '')
    .replace(/\s+/g, ' ')
    .trim()
  if (excerpt.length > 160 && query) {
    const match = matchingExcerpt(excerpt, query)
    if (match) return match
  }
  if (excerpt.length > 160) return `${excerpt.slice(0, 159).trim()}…`
  return excerpt
}
