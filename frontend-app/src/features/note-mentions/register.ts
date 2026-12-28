import { expectNotePlaceOfLink, showExpectedNotePlace } from './jump'
import { countNoteMentions } from './records'

export function registerNoteMentions(target: Window): void {
  target.prksCountNoteMentions = countNoteMentions
  target.prksShowExpectedNotePlace = showExpectedNotePlace
  // On the window: the workspace takes a click on a link at the document, and no component sees it.
  target.addEventListener('click', expectNotePlaceOfLink, true)
  target.addEventListener('auxclick', expectNotePlaceOfLink, true)
}
