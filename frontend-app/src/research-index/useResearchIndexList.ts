import { computed, nextTick, watch, type ComputedRef, type Ref } from 'vue'
import { nameFilterKey } from '../features/name-filter'
import { useStoredFilter } from '../features/stored-filter'

/**
 * Local search, header icon, and scope counts for a research index.
 * Filtering stays in the caller. This does not own route or durable state.
 */
export function useResearchIndexList<T>(options: {
  items: ComputedRef<readonly T[]>
  unavailable: ComputedRef<boolean>
  generation: ComputedRef<number>
  filter: (items: readonly T[], query: string) => readonly T[]
  /** Where the browser tab keeps this list's filter text. */
  filterKey: string
  icon: string
  rootEl: Ref<HTMLElement | null>
  titleIconHost: Ref<HTMLElement | null>
}) {
  const searchQuery = useStoredFilter(options.filterKey)
  const { rootEl, titleIconHost } = options

  const filtered = computed(() => options.filter(options.items.value, searchQuery.value))
  const hasQuery = computed(() => !!searchQuery.value && !!nameFilterKey(searchQuery.value))
  // Keep the user's spelling in the no-results message.
  const normalizedQuery = computed(() => window.prksCanonicalConceptName(searchQuery.value))
  const showToolbar = computed(() => !options.unavailable.value && options.items.value.length > 0)
  const showEmptyData = computed(
    () => !options.unavailable.value && !filtered.value.length && !hasQuery.value,
  )
  const showSearchEmpty = computed(
    () => !options.unavailable.value && !filtered.value.length && hasQuery.value,
  )

  const rowIconHtml = computed(() => {
    void options.generation.value
    return typeof window.prksIcon === 'function' ? window.prksIcon(options.icon, { size: 'sm' }) : ''
  })

  const scopeLine = computed(() => ({
    shown: filtered.value.length,
    total: options.items.value.length,
    filter: hasQuery.value,
  }))

  function paintTitleIcon(): void {
    const host = titleIconHost.value
    if (!host) return
    host.innerHTML =
      typeof window.prksPageHeaderIconHtml === 'function'
        ? window.prksPageHeaderIconHtml(options.icon)
        : ''
  }

  function refreshIcons(): void {
    const root = rootEl.value
    if (root && typeof window.prksRefreshIcons === 'function') window.prksRefreshIcons(root)
  }

  // Activate the same route link a pointer would, scoped to the originating pane.
  function openSingleMatch(): void {
    if (!hasQuery.value || filtered.value.length !== 1) return
    rootEl.value?.querySelector<HTMLAnchorElement>('a.prks-research-row')?.click()
  }

  function clearSearch(): void {
    searchQuery.value = ''
    // Match legacy research-index Clear: restore focus to the live search input.
    void nextTick(() => {
      rootEl.value?.querySelector<HTMLInputElement>('.prks-name-filter input')?.focus()
    })
  }

  // Paint once per header, including the first mount. Repainting after the
  // initial refresh would replace the SVG with an unprocessed placeholder.
  watch(titleIconHost, (host) => {
    if (!host) return
    paintTitleIcon()
    refreshIcons()
  }, { flush: 'post' })

  watch(
    () =>
      [
        options.generation.value,
        filtered.value.length,
        searchQuery.value,
        options.items.value.length,
      ] as const,
    async () => {
      await nextTick()
      refreshIcons()
    },
  )

  return {
    searchQuery,
    filtered,
    normalizedQuery,
    showToolbar,
    showEmptyData,
    showSearchEmpty,
    rowIconHtml,
    scopeLine,
    clearSearch,
    openSingleMatch,
  }
}
