/**
 * Classic-script entry. The maintainer build emits `frontend/js/note-save.js`
 * as the global `prksNoteSave`, the save state of every note editing session.
 */
export {
  abandonBlocked,
  beginSave,
  continueEdits,
  createNoteSave,
  editNote,
  noteSaveView,
  restoreNote,
  saveInFlight,
  settleSave,
} from './note-save'
