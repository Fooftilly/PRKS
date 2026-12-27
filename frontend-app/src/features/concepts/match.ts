import { rankNames } from '../../research-index/rankNames'
import { keyHas, nameFilterKey } from '../name-filter'
import type { ConceptIndexItem } from './types'

/** Client-side match over an already-loaded effective index row. No network. */
export function matchConceptIndexItem(item: ConceptIndexItem, query: string): boolean {
  return matchedConceptAlias(item, query) !== undefined
}

// An empty string means the visible title or parent already explains the hit.
export function matchedConceptAlias(item: ConceptIndexItem, query: string): string | undefined {
  if (!query) return ''
  const key = nameFilterKey(query)
  if (!key || keyHas(nameFilterKey(item.name), key)
    || item.parents.some(parent => keyHas(nameFilterKey(parent.name), key))) return ''
  return item.aliases.find(alias => keyHas(nameFilterKey(alias), key))
}

export function filterConceptIndexItems(
  items: readonly ConceptIndexItem[],
  query: string | null | undefined,
): ConceptIndexItem[] {
  if (!query) return items.slice()
  return rankNames(items.filter((item) => matchConceptIndexItem(item, query)), query)
}
