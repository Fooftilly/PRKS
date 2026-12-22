import { nextTick } from 'vue'
import { tabbableIn } from '../../modal/focus'

/**
 * Runs `run` for a Settings Retry button. A Retry that had focus and is gone once
 * `run` settles hands focus to the first control of the nearest part of the panel
 * that still has one; a Retry that stays gets focus back after its busy state.
 */
export async function retryWithFocus(event: Event, run: () => Promise<unknown>): Promise<void> {
  const trigger = event.currentTarget
  if (!(trigger instanceof HTMLElement) || document.activeElement !== trigger) {
    await run()
    return
  }
  const around: HTMLElement[] = []
  for (let node = trigger.parentElement; node; node = node.parentElement) {
    around.push(node)
    if (node.getAttribute('role') === 'tabpanel') break
  }
  await run()
  await nextTick()
  const now = document.activeElement
  if (now && now !== document.body && now !== trigger) return
  if (trigger.isConnected) {
    trigger.focus()
    return
  }
  for (const node of around) {
    if (!node.isConnected) continue
    const next = tabbableIn(node)[0] ?? (node.tabIndex >= 0 ? node : null)
    if (next) {
      next.focus()
      return
    }
  }
}
