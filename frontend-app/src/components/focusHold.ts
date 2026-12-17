import { ref } from 'vue'

/** True while focus is inside the element that takes these listeners. */
export function useFocusHold() {
  const held = ref(false)
  const listeners = {
    focusin(): void {
      held.value = true
    },
    focusout(event: FocusEvent): void {
      const root = event.currentTarget
      const next = event.relatedTarget
      if (!(root instanceof Node) || !(next instanceof Node) || !root.contains(next)) held.value = false
    },
  }
  return { held, listeners }
}
