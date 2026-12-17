import { ref, type TemplateRef, watch } from 'vue'

/** The sticky submit button can be pressed far above the end of the preview.
 * Reveal the refusal and its optional recovery action once both have rendered. */
export function useMergeError(errorMessage: TemplateRef<HTMLElement>) {
  const error = ref('')
  watch(error, (message) => {
    if (!message || !errorMessage.value) return
    errorMessage.value.focus({ preventScroll: true })
    errorMessage.value.scrollIntoView?.({ block: 'center', behavior: 'instant' })
  }, { flush: 'post' })
  return error
}
