/**
 * Bundle the message runtime and every catalog as a classic script.
 * Output: frontend/js/i18n.js
 * Does not write frontend/vue or touch the Vue application bundle.
 */
import { buildClassicScript } from './build-classic-script.mjs'

await buildClassicScript({
  entry: 'src/i18n/runtime-entry.ts',
  name: 'prksI18nRuntime',
  fileName: 'i18n.js',
  stagingName: '.i18n-build',
})
