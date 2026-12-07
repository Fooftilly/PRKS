import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue'

function online(state: string | undefined): boolean {
  return state === undefined || state === 'online'
}

/**
 * Whether the app has a connection, kept current while the component is mounted.
 * `onReconnect` runs when the connection returns: the shared query client does not refetch on reconnect.
 */
export function useConnected(onReconnect?: () => void): Ref<boolean> {
  const connected = ref(online(window.prksOfflineRuntimeState?.()))
  let stop: (() => void) | null = null
  onMounted(() => {
    connected.value = online(window.prksOfflineRuntimeState?.())
    stop =
      window.prksOfflineRuntimeSubscribe?.((state) => {
        const was = connected.value
        connected.value = online(state)
        if (!was && connected.value) onReconnect?.()
      }) ?? null
  })
  onBeforeUnmount(() => {
    stop?.()
    stop = null
  })
  return connected
}
