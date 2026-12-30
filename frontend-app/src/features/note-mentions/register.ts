import { expectPlaceOfLink, showExpectedNotePlace, takeFoundInPdf } from './jump'
import { countNoteMentions, noteMentionsChanged } from './records'

/** The operations that can change which links open a record, or the title of a note that has one. */
const CHANGES = new Set(['SET_WORK_RESEARCH_NOTE', 'SET_WORK_METADATA_FIELD', 'CREATE_WORK', 'DELETE_WORK',
  'SET_PERSON_METADATA_FIELD', 'CREATE_PERSON', 'DELETE_PERSON', 'CREATE_NOTE', 'SET_NOTE_FIELD', 'DELETE_NOTE'])

export function registerNoteMentions(target: Window): void {
  target.prksCountNoteMentions = countNoteMentions
  target.prksShowExpectedNotePlace = showExpectedNotePlace
  target.prksExpectPlaceOfLink = expectPlaceOfLink
  target.prksTakeFoundInPdf = takeFoundInPdf
  target.prksNoteMentionsChanged = noteMentionsChanged
  // A change of this page is reconciled by the offline runtime, which calls the function above.
  target.prksSync?.subscribe?.((event) => {
    const relayed = (event as { relayed?: { operation?: unknown } } | undefined)?.relayed
    if (relayed && CHANGES.has(String(relayed.operation))) noteMentionsChanged()
  })
}
