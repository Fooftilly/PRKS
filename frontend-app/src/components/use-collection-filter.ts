import { computed, ref, watch, type Ref } from 'vue'
import { nameFilterKey } from '../features/name-filter'
import { workCardMatchesFilter, type PrksWorkCardWork } from './work-card'
import type { KeptFilter } from '../route-surface/kept-filter'

/** Purely local to this pane. */
export function useCollectionFilter<Row extends PrksWorkCardWork>(
  rows: Readonly<Ref<readonly Row[]>>,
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

/** Enter in the filter goes to the first file that is still in the list. */
export function focusFirstCard(collection: HTMLElement | null): void {
  for (const card of collection?.querySelectorAll<HTMLElement>('.project-card--work-card') ?? []) {
    if (!card.getClientRects().length) continue
    const control = card.querySelector<HTMLElement>('.work-card__checkbox') ??
      card.querySelector<HTMLElement>('.work-card__link')
    if (!control) continue
    control.focus()
    return
  }
}
