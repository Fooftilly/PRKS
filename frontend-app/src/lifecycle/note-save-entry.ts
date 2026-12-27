/**
 * Classic-script entry. The maintainer build emits `frontend/js/note-save.js`
 * as the global `prksNoteSave`, the save state of every note editing session.
 */
export {
  abandonBlocked,
  adoptConfirmed,
  beginSave,
  continueEdits,
  createNoteSave,
  editNote,
  handOffNoteSave,
  noteSaveView,
  noteText,
  restoreNote,
  saveInFlight,
  settleSave,
} from './note-save'
export { placeAfter, textChanges } from './text-changes'
