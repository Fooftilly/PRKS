import { shallowRef } from 'vue'
import type { PrksWorkCardWork } from './work-card'

export interface WorkMenuRequest {
  readonly id: string
  readonly title: string
  readonly href: string
  readonly status: string
  readonly work: PrksWorkCardWork
  readonly card: HTMLElement
  /** The button of the card, or the point under the pointer. */
  readonly at: { getBoundingClientRect(): DOMRect }
}

/** The file whose menu is open. One menu serves all cards. */
export const workMenu = shallowRef<WorkMenuRequest | null>(null)

const HOLD_MS = 500
const MOVED_PX = 10

/** Runs `open` when a finger stays on the card. */
export function onHold(event: PointerEvent, open: () => void): void {
  if (event.pointerType !== 'touch' || !event.isPrimary) return
  const touch = new AbortController()
  const { signal } = touch
  const timer = setTimeout(() => {
    touch.abort()
    open()
    // Without the mouse events that follow the touch, the menu keeps the focus and the link is not clicked.
    const release = new AbortController()
    window.addEventListener('touchend', (ended) => ended.preventDefault(), { capture: true, passive: false, signal: release.signal })
    for (const type of ['touchend', 'touchcancel', 'touchstart']) {
      window.addEventListener(type, () => release.abort(), { signal: release.signal })
    }
  }, HOLD_MS)
  signal.addEventListener('abort', () => clearTimeout(timer))
  const end = (): void => touch.abort()
  for (const type of ['pointerup', 'pointercancel', 'contextmenu']) window.addEventListener(type, end, { capture: true, signal })
  window.addEventListener('pointermove', (moved) => {
    if (Math.hypot(moved.clientX - event.clientX, moved.clientY - event.clientY) > MOVED_PX) end()
  }, { capture: true, signal })
}

/** A right click in a field or on marked text belongs to the browser. */
export function keepsBrowserMenu(event: MouseEvent): boolean {
  const target = event.target as Element
  if (event.shiftKey || target.closest('input, textarea, select, [contenteditable="true"]')) return true
  const marked = window.getSelection()
  return !!marked && !marked.isCollapsed && marked.getRangeAt(0).intersectsNode(target)
}
