import { computed, ref, watch, type Ref } from 'vue'
import { nameFilterKey } from '../features/name-filter'
import { workCardMatchesFilter, type PrksWorkCardWork } from './work-card'
import type { KeptFilter } from '../route-surface/kept-filter'

/** Purely local to this pane. Never replace or reorder the selection controller's cards. */
export function useCollectionFilter(
  rows: Readonly<Ref<readonly PrksWorkCardWork[]>>,
  scope: () => string | undefined,
  kept?: KeptFilter,
) {
  const query = ref(kept?.query ?? '')
  watch(scope, () => { query.value = '' }, { flush: 'sync' })
  if (kept) watch(query, (value) => { kept.query = value }, { flush: 'sync' })
  const matching = computed(() => {
    const needle = query.value.trim() ? nameFilterKey(query.value) : ''
    if (!needle) return null
    return new Set(rows.value.filter((work) => workCardMatchesFilter(work, needle)))
  })
  return { query, matching }
}
