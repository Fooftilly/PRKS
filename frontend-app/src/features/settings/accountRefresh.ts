import type { QueryClient } from '@tanstack/vue-query'
import { prksQueryKeys } from '../../query/keys'

/**
 * Read the account again after a change to its password or factors. A read
 * still in flight may predate the change and would be reused, so it is
 * cancelled first.
 */
export async function refreshAccount(queryClient: QueryClient): Promise<void> {
  await queryClient.cancelQueries({ queryKey: prksQueryKeys.account.all() })
  await queryClient.invalidateQueries({ queryKey: prksQueryKeys.account.all() })
}
