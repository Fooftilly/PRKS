import { ref } from 'vue'

/**
 * True from the filter's first focus until focus leaves its section. Releasing on
 * the filter's own blur unmounts it on mouse down over a result and loses the click.
 */
export function useFocusHold() {
  const held = ref(false)
  return {
    held,
    filter: {
      focusin(): void {
        held.value = true
      },
    },
    section: {
      focusout(event: FocusEvent): void {
        const root = event.currentTarget
        const next = event.relatedTarget
        if (!(root instanceof Node) || !(next instanceof Node) || !root.contains(next)) held.value = false
      },
    },
  }
}
