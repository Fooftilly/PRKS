import { onScopeDispose, ref, shallowRef, watch } from 'vue'
import type { SavedView } from '../../api/saved-views'
import { isAbortError } from '../../api/http'
import { savedViewRecords, type SavedViewRecords } from '../saved-views/records'

export type SourceViewStatus = 'none' | 'loading' | 'ready' | 'deleted' | 'failed'

/** The Saved View a search was opened from. Its read does not hold the results back. */
export function useSourceView(viewId: () => string, records: SavedViewRecords = savedViewRecords()) {
  const status = ref<SourceViewStatus>('none')
  const view = shallowRef<SavedView | null>(null)
  let reading: AbortController | null = null

  async function load(): Promise<void> {
    reading?.abort()
    reading = null
    view.value = null
    const id = viewId()
    if (!id) {
      status.value = 'none'
      return
    }
    status.value = 'loading'
    const { signal } = (reading = new AbortController())
    try {
      const found = await records.get(id, signal)
      if (signal.aborted) return
      view.value = found
      status.value = found ? 'ready' : 'deleted'
    } catch (err) {
      if (!signal.aborted && !isAbortError(err)) status.value = 'failed'
    }
  }

  watch(viewId, () => void load(), { immediate: true })
  onScopeDispose(() => reading?.abort())

  return { status, view, reload: load }
}
