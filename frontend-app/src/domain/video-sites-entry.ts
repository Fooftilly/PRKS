/**
 * Classic-script entry. The maintainer build emits `frontend/js/video-sites.js`
 * as the global `prksVideoSites`, which `work-source-state.js` reads. The Vue
 * application imports `./video-sites` and does not import this entry.
 */
export { isVideoId, readVideo, videoKeepsDocType } from './video-sites'
