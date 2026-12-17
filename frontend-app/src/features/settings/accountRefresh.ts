import { watch, type Ref } from 'vue'
import type { QueryClient, QueryKey } from '@tanstack/vue-query'
import { prksQueryKeys } from '../../query/keys'
import { settingsActiveCategory, settingsOpenCount } from './navigation'

/**
 * Read the account again after a change to its password or factors. A read
 * still in flight may predate the change and would be reused, so it is
 * cancelled first.
 */
export async function refreshAccount(queryClient: QueryClient): Promise<void> {
  await queryClient.cancelQueries({ queryKey: prksQueryKeys.account.all() })
  await queryClient.invalidateQueries({ queryKey: prksQueryKeys.account.all() })
}

interface AccountRead {
  data: Ref<unknown>
  isError: Ref<boolean>
  isFetching: Ref<boolean>
  refetch: () => Promise<unknown>
}

/**
 * Settings keeps the Account panels mounted: read again when the modal or the
 * Account category reopens. A first read still in flight may predate the
 * reopening and would be reused, so it is cancelled first.
 */
export function rereadOnReturn(queryClient: QueryClient, queryKey: QueryKey, read: AccountRead): void {
  function reread(): void {
    if (read.isFetching.value) {
      void queryClient.cancelQueries({ queryKey }).then(() => read.refetch())
    } else if (read.data.value !== undefined || read.isError.value) {
      void read.refetch()
    }
  }
  // Sync: the state is the one from before this opening enabled the query, so a first opening reads once.
  watch(settingsActiveCategory, (now, before) => {
    if (now === 'account' && before !== 'account') reread()
  }, { flush: 'sync' })
  watch(settingsOpenCount, () => {
    if (settingsActiveCategory.value === 'account') reread()
  }, { flush: 'sync' })
}
