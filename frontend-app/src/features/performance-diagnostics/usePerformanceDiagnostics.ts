import { NO_TEXT, t, type LiveText } from '../../i18n'
import { computed, ref, shallowRef, watch } from 'vue'
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query'
import {
  getPerformanceDiagnostics,
  performanceDiagnosticsErrorMessage,
  performanceDiagnosticsOwnerOnly,
  resetPerformanceDiagnostics,
} from '../../api/performance-diagnostics'
import { isAbortError } from '../../api/http'
import { prksQueryKeys } from '../../query/keys'
import { performanceDiagnosticsEnabled } from './activation'
import { readClientRequestSnapshot, resetClientRequestCoordinator, type ClientRequestSnapshot } from './client-snapshot'

const LOAD_ERROR: LiveText = () => t('performance.loadError')
const RESET_ERROR: LiveText = () => t('performance.resetError')

const OWNER_ONLY: LiveText = () => t('performance.ownerOnly')

/** The server's explanation as sent; otherwise `fallback`, resolved at render. */
function failureText(error: unknown, fallback: LiveText): LiveText {
  if (performanceDiagnosticsOwnerOnly(error)) return OWNER_ONLY
  const explained = performanceDiagnosticsErrorMessage(error, '')
  return explained ? () => explained : fallback
}

/**
 * Server snapshot is TanStack Query state (stale until Refresh or Reset).
 * The client-coordinator paragraph is local process state captured when a
 * server read settles. It is not a second cache of the diagnostics response.
 */
export function usePerformanceDiagnostics() {
  const queryClient = useQueryClient()
  const clientSnapshot = ref<ClientRequestSnapshot | null>(null)
  /** Resolved at render, so a status already shown follows a language change. */
  const statusText = shallowRef<LiveText>(NO_TEXT)
  const refreshLocked = ref(false)
  const resetLocked = ref(false)
  const enabled = performanceDiagnosticsEnabled()

  const query = useQuery({
    queryKey: prksQueryKeys.performanceDiagnostics.snapshot(),
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 30 * 60 * 1000,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async ({ signal }) => {
      const snapshot = await getPerformanceDiagnostics(signal)
      clientSnapshot.value = readClientRequestSnapshot()
      return snapshot
    },
  })

  watch(query.error, (error) => {
    if (!error || isAbortError(error)) return
    statusText.value = failureText(error, LOAD_ERROR)
  })

  async function reloadFromServer(): Promise<void> {
    await queryClient.invalidateQueries({ queryKey: prksQueryKeys.performanceDiagnostics.all() })
  }

  const resetMutation = useMutation({
    retry: 0,
    mutationFn: resetPerformanceDiagnostics,
    onSuccess: async () => {
      resetClientRequestCoordinator()
      await reloadFromServer()
    },
  })

  function applyLoadError(error: unknown, fallback: LiveText): void {
    if (isAbortError(error)) return
    statusText.value = failureText(error, fallback)
  }

  async function refresh(): Promise<void> {
    if (refreshLocked.value || resetLocked.value) return
    refreshLocked.value = true
    statusText.value = NO_TEXT
    try {
      await reloadFromServer()
    } catch (error) {
      applyLoadError(error, LOAD_ERROR)
      return
    } finally {
      refreshLocked.value = false
    }
    if (query.isError.value) applyLoadError(query.error.value, LOAD_ERROR)
  }

  async function resetMeasurements(): Promise<void> {
    if (resetLocked.value) return
    resetLocked.value = true
    statusText.value = NO_TEXT
    try {
      await resetMutation.mutateAsync()
    } catch (error) {
      applyLoadError(error, RESET_ERROR)
      return
    } finally {
      resetLocked.value = false
    }
    if (query.isError.value) {
      applyLoadError(query.error.value, RESET_ERROR)
      return
    }
    statusText.value = () => t('performance.wasReset')
  }

  const isRefreshPending = computed(() => refreshLocked.value)
  const isResetPending = computed(() => resetLocked.value || resetMutation.isPending.value)

  return {
    data: query.data,
    isPending: query.isPending,
    isFetching: query.isFetching,
    isRefreshPending,
    isResetPending,
    isError: query.isError,
    clientSnapshot,
    statusText,
    refresh,
    resetMeasurements,
  }
}
