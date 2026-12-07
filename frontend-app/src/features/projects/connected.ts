import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue'

function online(state: string | undefined): boolean {
  return state === undefined || state === 'online'
}

/** Whether the app has a connection, kept current while the component is mounted. */
export function useConnected(): Ref<boolean> {
  const connected = ref(online(window.prksOfflineRuntimeState?.()))
  let stop: (() => void) | null = null
  onMounted(() => {
    connected.value = online(window.prksOfflineRuntimeState?.())
    stop = window.prksOfflineRuntimeSubscribe?.((state) => (connected.value = online(state))) ?? null
  })
  onBeforeUnmount(() => {
    stop?.()
    stop = null
  })
  return connected
}
