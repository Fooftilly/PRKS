import { h, type FunctionalComponent, type VNodeChild } from 'vue'

const LINK = /\[\[pdf:([^\]|]+)(?:\|([^\]]*))?\]\]/g

/** Plain text of the reader in which a link to a place in a PDF works. */
export const LinkedText: FunctionalComponent<{ text: string }> = ({ text }) => {
  const parts: VNodeChild[] = []
  let from = 0
  for (const link of text.matchAll(LINK)) {
    const [mark, target = '', named = ''] = link
    const id = target.trim()
    const label = named.trim() || (window.prksDefaultLabelForPdfAnnId?.(id) ?? id)
    parts.push(text.slice(from, link.index), h('a', { href: '#', class: 'wiki-link-pdf-ann', 'data-pdf-ann-id': id }, label))
    from = link.index + mark.length
  }
  parts.push(text.slice(from))
  return parts
}
LinkedText.props = ['text']

function follow(event: MouseEvent): void {
  const link = event.target instanceof Element ? event.target.closest<HTMLElement>('a.wiki-link-pdf-ann') : null
  // The notes of a file have an editor of their own that follows them.
  if (!link || link.closest('.work-notes-editor-wrap')) return
  event.preventDefault()
  const pane = window.prksContextFromElement?.(link)
  const intent = window.prksWorkspaceNavigationIntent?.(event) ?? 'current'
  if (!pane || intent === 'ignore') return
  const { pdfAnnId, passageId } = link.dataset
  if (passageId) void window.prksOpenPassageFromNotes?.(passageId, pane, intent)
  else if (pdfAnnId) void window.prksJumpToPdfAnnotationFromNotes?.(pdfAnnId, pane, intent)
}

export function registerPdfLinks(root: Document): void {
  root.addEventListener('click', follow)
  root.addEventListener('auxclick', follow)
}
