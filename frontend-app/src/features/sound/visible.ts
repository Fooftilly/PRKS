import { computed, onBeforeUnmount, onMounted, reactive, type Ref } from 'vue'
import { player } from './player'

/** The recordings on the screen, a row for each pane. */
const panes = reactive(new Map<symbol, string>())

/** A page in a tab that is not in front has no size. */
export function useSoundOnScreen(pane: Ref<HTMLElement | null>, assetId: string): void {
  const own = Symbol(assetId)
  let size: ResizeObserver | undefined
  onMounted(() => {
    panes.set(own, assetId)
    size = new ResizeObserver(([entry]) => {
      if (entry!.contentRect.width) panes.set(own, assetId)
      else panes.delete(own)
    })
    size.observe(pane.value!)
  })
  onBeforeUnmount(() => {
    size?.disconnect()
    panes.delete(own)
  })
}

/** The sound that goes on, or waits, out of sight. */
export const soundOffScreen = computed(() => {
  const sound = player.sound
  return sound && ![...panes.values()].includes(sound.assetId) ? sound : null
})
