import { onBeforeUnmount, ref, watch, type Ref } from 'vue'

/**
 * Whether the library has no file, read when `when` becomes true. Null until
 * the answer is there. A read that fails does not claim an empty library.
 * A new `source` (the page has fresh data) reads again.
 */
export function useLibraryEmpty(when: () => boolean, source: () => unknown): Ref<boolean | null> {
  const empty = ref<boolean | null>(null)
  let latest = 0
  watch([when, source], async ([needed]) => {
    const read = ++latest
    if (!needed) {
      empty.value = null
      return
    }
    let files: unknown[] | null = null
    try {
      files = window.prksResolveOfflineRecentlyAdded?.(await window.prksOfflineRecentlyAddedFetch?.()) ?? null
    } catch {
      // The page then keeps its own text.
    }
    if (read === latest) empty.value = files?.length === 0
  }, { immediate: true })
  onBeforeUnmount(() => { latest += 1 })
  return empty
}
