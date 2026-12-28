import { expectNotePlaceOfLink, showExpectedNotePlace } from './jump'
import { countNoteMentions } from './records'

export function registerNoteMentions(target: Window): void {
  target.prksCountNoteMentions = countNoteMentions
  target.prksShowExpectedNotePlace = showExpectedNotePlace
  target.prksExpectNotePlaceOfLink = expectNotePlaceOfLink
}
