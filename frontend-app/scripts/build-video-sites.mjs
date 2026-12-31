/**
 * Bundle the list of video sites as a classic script.
 * Output: frontend/js/video-sites.js
 * Does not write frontend/vue or touch the Vue application bundle.
 */
import { buildClassicScript } from './build-classic-script.mjs'

await buildClassicScript({
  entry: 'src/domain/video-sites-entry.ts',
  name: 'prksVideoSites',
  fileName: 'video-sites.js',
  stagingName: '.video-sites-build',
})
