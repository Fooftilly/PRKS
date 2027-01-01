import { computed, onScopeDispose, shallowRef } from 'vue'
import { t } from '../i18n'

/** Copies with `prksCopyTextToClipboard` and shows the result for a short time. Only the most recent
 * attempt can publish a result; every attempt answers with its own. Never keep the copied text in feedback.
 * `message` is for one status region that stays mounted with the view. */
export function useCopyFeedback(
  copied: () => string = () => t('common.status.copied'),
  failed: () => string = () => t('common.status.copyFailed'),
) {
  const result = shallowRef<{ id: string; ok: boolean } | null>(null)
  let sequence = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  function clear(): void {
    sequence++
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    result.value = null
  }

  async function copyText(id: string, text: string): Promise<boolean> {
    clear()
    const attempt = sequence
    let ok = false
    try {
      if (window.prksCopyTextToClipboard) {
        await window.prksCopyTextToClipboard(text)
        ok = true
      }
    } catch {
      // Report failure even when the browser refuses both copy methods.
    }
    if (attempt === sequence) {
      result.value = { id, ok }
      timer = setTimeout(clear, 2500)
    }
    return ok
  }

  const message = computed(() => result.value ? (result.value.ok ? copied() : failed()) : '')

  onScopeDispose(clear)
  return { copyText, result, message, clear }
}
