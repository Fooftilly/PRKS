import { onUpdated, type Ref } from 'vue'

/**
 * Keeps the keyboard in a list whose row goes away: the focus moves to the
 * same control of the next row, or to `fallback` when the list is empty.
 */
export function useRemovalFocus(root: Ref<HTMLElement | null>, controls: string, fallback: string) {
  let held: { control: Element; at: number; prefer?: string } | null = null

  function hold(control: Element, prefer?: string): void {
    held = { control, at: Array.from(root.value?.querySelectorAll(controls) ?? []).indexOf(control), prefer }
  }

  onUpdated(() => {
    if (!held || held.control.isConnected) return
    const { at, prefer } = held
    held = null
    if (document.activeElement && document.activeElement !== document.body) return
    const rest = Array.from(root.value?.querySelectorAll<HTMLElement>(controls) ?? [])
    const next = (prefer && rest.find((control) => control.matches(prefer))) || rest[Math.min(at, rest.length - 1)] ||
      document.querySelector<HTMLElement>(fallback)
    next?.focus({ preventScroll: true })
  })

  return hold
}
