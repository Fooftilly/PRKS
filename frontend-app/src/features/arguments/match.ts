import { rankNames } from '../../research-index/rankNames'
import { keyHas, nameFilterKey, nameMatches } from '../name-filter'
import { matchingExcerpt } from '../../research-index/matchingExcerpt'
import { t, type PlainMessageKey } from '../../i18n'
import type { ArgumentIndexItem, ArgumentKind, ArgumentKindFilter } from './types'

type ArgumentHit =
  | { field: 'visible' }
  | { field: 'source' | 'target' | 'body'; text: string }

// Match only loaded fields. Rendering an excerpt must never decide membership.
function findArgumentHit(item: ArgumentIndexItem, query: string): ArgumentHit | undefined {
  const key = nameFilterKey(query)
  if (!key || keyHas(nameFilterKey(item.name), key) || keyHas(nameFilterKey(item.kind), key)) {
    return { field: 'visible' }
  }
  const target = item.targets.find(target => keyHas(nameFilterKey(target.name), key))
  if (target) return { field: 'target', text: target.name }
  const source = item.sources.find(source => nameMatches(source.work_title, query))
  if (source) return { field: 'source', text: source.work_title }
  if (keyHas(nameFilterKey(item.main_text), key)) return { field: 'body', text: item.main_text }
}

export function matchArgumentIndexItem(item: ArgumentIndexItem, query: string): boolean {
  return findArgumentHit(item, query) !== undefined
}

export function argumentMatch(item: ArgumentIndexItem, query: string): string | undefined {
  if (!query) return ''
  const hit = findArgumentHit(item, query)
  if (!hit) return
  switch (hit.field) {
    case 'visible': return ''
    case 'target': return t('arguments.index.matchedTarget', { name: hit.text })
    case 'source': return t('arguments.index.matchedSource', { name: hit.text })
    case 'body': return matchingExcerpt(hit.text, query)
  }
}

export function filterArgumentIndexItems(
  items: readonly ArgumentIndexItem[],
  query: string | null | undefined,
): ArgumentIndexItem[] {
  if (!query) return items.slice()
  return rankNames(items.filter((item) => matchArgumentIndexItem(item, query)), query)
}

export function normalizeArgumentKindFilter(kind: string | null | undefined): ArgumentKindFilter {
  if (kind === 'argument' || kind === 'stance') return kind
  return 'all'
}

export function argumentKindUi(kind: string | null | undefined): {
  plural: string
  empty: string
  noMatch: (query: string) => string
  creationKinds: ArgumentKind[]
} {
  const filter = normalizeArgumentKindFilter(kind)
  const keys = KIND_UI_KEYS[filter]
  return {
    plural: t(keys.plural),
    empty: t(keys.empty),
    noMatch: (query) =>
      t(
        filter === 'argument'
          ? 'arguments.index.noMatch.argument'
          : filter === 'stance'
            ? 'arguments.index.noMatch.stance'
            : 'arguments.index.noMatch.all',
        { query },
      ),
    creationKinds: filter === 'all' ? ['argument', 'stance'] : [filter],
  }
}

const KIND_UI_KEYS: Record<ArgumentKindFilter, { plural: PlainMessageKey; empty: PlainMessageKey }> = {
  all: { plural: 'arguments.index.scope.all', empty: 'arguments.index.empty.all' },
  argument: { plural: 'arguments.index.scope.argument', empty: 'arguments.index.empty.argument' },
  stance: { plural: 'arguments.index.scope.stance', empty: 'arguments.index.empty.stance' },
}

/** Canonical index hash. Kind filters are real routes, not local-only state. */
export function argumentIndexHash(kind: string | null | undefined): string {
  const filter = normalizeArgumentKindFilter(kind)
  if (filter === 'all') return '#/arguments'
  return `#/arguments?kind=${encodeURIComponent(filter)}`
}

/** New target rows default to supports for Arguments and holds for Stances. */
export function defaultArgumentVerdict(kind: string | null | undefined): string {
  return kind === 'stance' ? 'holds' : 'supports'
}
