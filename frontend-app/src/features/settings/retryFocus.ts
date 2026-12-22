import { nextTick } from 'vue'
import { tabbableIn } from '../../modal/focus'

/**
 * Runs `run` for a Settings Retry button. A Retry that had focus and is gone once
 * `run` settles hands focus to the first control at or after its old place, so
 * focus never jumps back to an earlier control such as Sign out. With nothing
 * after it, focus goes to a focusable part of the panel, and only then to the
 * panel's first control. A Retry that stays gets focus back after its busy state.
 */
export async function retryWithFocus(event: Event, run: () => Promise<unknown>): Promise<void> {
  const trigger = event.currentTarget
  if (!(trigger instanceof HTMLElement) || document.activeElement !== trigger) {
    await run()
    return
  }
  const around: Array<{ node: HTMLElement; before: Element[] }> = []
  let child: Element = trigger
  for (let node = trigger.parentElement; node; node = node.parentElement) {
    const before: Element[] = []
    for (let sibling = child.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      before.push(sibling)
    }
    around.push({ node, before })
    if (node.getAttribute('role') === 'tabpanel') break
    child = node
  }
  await run()
  await nextTick()
  const now = document.activeElement
  if (now && now !== document.body && now !== trigger) return
  if (trigger.isConnected) {
    trigger.focus()
    return
  }
  const surviving = around.filter(({ node }) => node.isConnected)
  if (!surviving.length) return
  // What replaced the Retry starts after the nearest earlier sibling that survived.
  const start = surviving[0]
  const anchor = start.before.find(sibling => sibling.isConnected)
  const follows = (el: Element): boolean =>
    anchor
      ? !anchor.contains(el) && !!(anchor.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)
      : !!(start.node.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)
  const next =
    surviving.map(({ node }) => tabbableIn(node).find(follows)).find(Boolean) ??
    surviving.find(({ node }) => node.tabIndex >= 0)?.node ??
    surviving.map(({ node }) => tabbableIn(node)[0]).find(Boolean)
  next?.focus()
}
