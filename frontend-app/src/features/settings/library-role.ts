import { useQuery } from '@tanstack/vue-query'
import { computed, ref, watch, type ComputedRef } from 'vue'
import { getLibraryRole, type LibraryRole } from '../../api/account'
import { prksQueryKeys } from '../../query/keys'
import { settingsOpenCount } from './navigation'

/**
 * What this session's role can use in Settings. It is a display rule: the
 * server refuses what a role may not do. A role that could not be read, as
 * without a connection, hides nothing.
 */
export function useLibraryRole(): { owns: ComputedRef<boolean>; edits: ComputedRef<boolean> } {
  // The surface mounts hidden at startup, which is not an opening and reads nothing.
  const wanted = ref(false)
  const role = useQuery<LibraryRole>({
    queryKey: prksQueryKeys.account.libraryRole(),
    enabled: wanted,
    staleTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
    queryFn: ({ signal }) => getLibraryRole(signal),
  })
  watch(settingsOpenCount, () => {
    if (document.getElementById('settings-modal')?.classList.contains('hidden') !== false) return
    if (wanted.value) void role.refetch()
    wanted.value = true
  }, { immediate: true })
  return {
    owns: computed(() => (role.data.value ?? 'owner') === 'owner'),
    edits: computed(() => role.data.value !== 'reader'),
  }
}
