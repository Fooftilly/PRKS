import { placeOutsideCode } from './code-blocks'
import { canMoveNoteLevel, moveNoteLevel } from './levels'
import { renderNoteMarkdown } from './render'
import { toggleNoteTask, toggleTaskList } from './tasks'

/** The text of a footnote, and the number that led to it: a note can cite one footnote more than once. */
const cameFrom = new WeakMap<Element, HTMLElement>()

/** The footnote buttons work wherever a note is shown. Notes bring no ids, so the pair is found inside its own note. */
function followFootnote(event: Event): void {
  const from = event.target instanceof Element ? event.target.closest('[data-prks-footnote], [data-prks-footnote-back]') : null
  const note = from?.closest('.editor-preview, .editor-preview-side, .research-md')
  if (!from || !note) return
  const number = from.getAttribute('data-prks-footnote')
  let target = note.querySelector<HTMLElement>(number
    ? `[data-prks-footnote-text="${Number(number)}"]`
    : `[data-prks-footnote="${Number(from.getAttribute('data-prks-footnote-back'))}"]`)
  if (!target) return
  if (number) cameFrom.set(target, from as HTMLElement)
  else {
    const origin = cameFrom.get(from.closest('[data-prks-footnote-text]')!)
    if (origin && note.contains(origin)) target = origin
  }
  target.scrollIntoView({ block: 'nearest' })
  target.focus({ preventScroll: true })
}

export function registerNoteMarkdownBridge(target: Window = window): void {
  target.prksRenderNoteMarkdown = renderNoteMarkdown
  target.prksToggleNoteTask = toggleNoteTask
  target.prksToggleTaskList = toggleTaskList
  target.prksMoveNoteLevel = moveNoteLevel
  target.prksPlaceOutsideCode = placeOutsideCode
  target.prksCanMoveNoteLevel = canMoveNoteLevel
  target.document.addEventListener('click', followFootnote)
}
