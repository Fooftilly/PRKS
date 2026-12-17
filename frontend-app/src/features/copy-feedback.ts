import { onScopeDispose, shallowRef } from 'vue'

/** Use the same clipboard fallback on LAN and HTTPS. Only the most recent
 * attempt can publish a result. Never keep the copied text in feedback. */
export function useCopyFeedback() {
  const result = shallowRef<{ id: string; ok: boolean } | null>(null)
  let sequence = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  function clear(): void {
    sequence++
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    result.value = null
  }

  async function copyText(id: string, text: string): Promise<void> {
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
    if (attempt !== sequence) return
    result.value = { id, ok }
    timer = setTimeout(clear, 2500)
  }

  onScopeDispose(clear)
  return { copyText, result, clear }
}
