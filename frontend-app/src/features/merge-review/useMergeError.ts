import { ref, useTemplateRef, watch } from 'vue'

/** The sticky submit button can be pressed far above the end of the preview.
 * Reveal the refusal and its optional recovery action once both have rendered. */
export function useMergeError(messageRef: string) {
  const error = ref('')
  const errorMessage = useTemplateRef<HTMLElement>(messageRef)
  watch(error, (message) => {
    if (!message || !errorMessage.value) return
    errorMessage.value.focus({ preventScroll: true })
    errorMessage.value.scrollIntoView?.({ block: 'center', behavior: 'instant' })
  }, { flush: 'post' })
  return error
}
