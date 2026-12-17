import { computed, ref, watch, type Ref } from 'vue'
import { workCardSearchFields, type PrksWorkCardWork } from './work-card'

function normalize(value: unknown): string {
  return String(value ?? '').normalize('NFC').toLocaleLowerCase()
}

/** Purely local to this pane. Never replace or reorder the selection controller's cards. */
export function useCollectionFilter(
  rows: Readonly<Ref<readonly PrksWorkCardWork[]>>,
  scope: () => string | undefined,
) {
  const query = ref('')
  watch(scope, () => { query.value = '' }, { flush: 'sync' })
  const terms = computed(() => normalize(query.value).split(/\s+/u).filter(Boolean))
  const index = computed(() => rows.value.map(work => ({
    work, text: workCardSearchFields(work).map(normalize).join(' '),
  })))
  const matching = computed(() => {
    if (!terms.value.length) return null
    const hits = new Set<PrksWorkCardWork>()
    for (const { work, text } of index.value) {
      if (terms.value.every(term => text.includes(term))) hits.add(work)
    }
    return hits
  })
  return { query, matching }
}
