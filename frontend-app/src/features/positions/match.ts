import { rankNames } from '../../research-index/rankNames'
import { keyHas, nameFilterKey } from '../name-filter'
import { matchingExcerpt } from '../../research-index/matchingExcerpt'
import type { PositionIndexItem } from './types'

/** Client-side match over an already-loaded effective index row. No network. */
export function matchPositionIndexItem(item: PositionIndexItem, query: string): boolean {
  const q = nameFilterKey(query)
  if (!q) return true
  if (keyHas(nameFilterKey(item.name), q)) return true
  return keyHas(nameFilterKey(item.description), q)
}

export function filterPositionIndexItems(
  items: readonly PositionIndexItem[],
  query: string | null | undefined,
): PositionIndexItem[] {
  if (!query) return items.slice()
  return rankNames(items.filter((item) => matchPositionIndexItem(item, query)), query)
}

/** Visible description excerpt. Matches the legacy 159-char clip plus ellipsis. */
export function positionDescriptionExcerpt(description: string | null | undefined, query = ''): string {
  const excerpt = window.prksCanonicalConceptName(description ?? '')
  if (excerpt.length > 160 && query) {
    const match = matchingExcerpt(excerpt, query)
    if (match) return match
  }
  if (excerpt.length > 160) return `${window.prksCanonicalConceptName(excerpt.slice(0, 159))}…`
  return excerpt
}
