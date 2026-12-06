/**
 * Bundle the note save session model as a classic script.
 * Output: frontend/js/note-save.js
 * Does not write frontend/vue or touch the Vue application bundle.
 */
import { buildClassicScript } from './build-classic-script.mjs'

await buildClassicScript({
  entry: 'src/lifecycle/note-save-entry.ts',
  name: 'prksNoteSave',
  fileName: 'note-save.js',
  stagingName: '.note-save-build',
})
