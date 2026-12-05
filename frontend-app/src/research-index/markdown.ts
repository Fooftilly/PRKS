/**
 * Narrow boundary to the shared research-markdown preview helper.
 * Vue must not invent a second markdown engine or unsanitized HTML path.
 * `emptyHtml` is the feature's own empty-state sentence.
 */
/** `text` as an escaped empty-state paragraph for `researchMarkdownHtml`. */
export function emptyParagraphHtml(text: string): string {
  // i18n-exempt: markup around translated text
  return `<p class="meta-row">${escapeText(text)}</p>`
}

function escapeText(raw: string): string {
  const esc = window.prksEscapeHtml
  if (typeof esc === 'function') return esc(raw)
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function researchMarkdownHtml(
  text: string | null | undefined,
  emptyHtml: string,
): string {
  const raw = String(text || '')
  const fn = window.prksResearchMarkdownHtml
  if (typeof fn === 'function') return fn(raw)
  if (!raw.trim()) return emptyHtml
  // i18n-exempt: markup around user text
  return `<p>${escapeText(raw)}</p>`
}
