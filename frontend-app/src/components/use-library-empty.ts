import { onBeforeUnmount, ref, watch, type Ref } from 'vue'

/**
 * Whether the library has no file, read when `when` becomes true. Null until
 * the answer is there. A read that fails does not claim an empty library.
 */
export function useLibraryEmpty(when: () => boolean): Ref<boolean | null> {
  const empty = ref<boolean | null>(null)
  let latest = 0
  watch(when, async (needed) => {
    const read = ++latest
    empty.value = null
    if (!needed) return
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
