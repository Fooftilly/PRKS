import { renderNoteMarkdown } from './render'
import { toggleNoteTask, toggleTaskList } from './tasks'

/** The footnote buttons work wherever a note is shown. Notes bring no ids, so the pair is found inside its own note. */
function followFootnote(event: Event): void {
  const from = event.target instanceof Element ? event.target.closest('[data-prks-footnote], [data-prks-footnote-back]') : null
  const note = from?.closest('.editor-preview, .editor-preview-side, .research-md')
  if (!from || !note) return
  const number = from.getAttribute('data-prks-footnote')
  const target = note.querySelector<HTMLElement>(number
    ? `[data-prks-footnote-text="${Number(number)}"]`
    : `[data-prks-footnote="${Number(from.getAttribute('data-prks-footnote-back'))}"]`)
  target?.scrollIntoView({ block: 'nearest' })
  target?.focus({ preventScroll: true })
}

export function registerNoteMarkdownBridge(target: Window = window): void {
  target.prksRenderNoteMarkdown = renderNoteMarkdown
  target.prksToggleNoteTask = toggleNoteTask
  target.prksToggleTaskList = toggleTaskList
  target.document.addEventListener('click', followFootnote)
}
