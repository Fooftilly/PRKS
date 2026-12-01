/**
 * Classic-script entry. The maintainer build emits frontend/js/work-route-projection.js.
 * The Vue application does not import this module. No Vue mount, Pinia, or Vue Router.
 */
import {
  mergedWorkTarget,
  projectWorkRoute,
  publishWorkRouteProjection,
  replaceWorkRoutePlacement,
  workOpenShouldRecord,
} from './projection'

type WorkRouteGlobal = typeof globalThis & {
  prksMergedWorkTarget: typeof mergedWorkTarget
  prksProjectWorkRoute: typeof projectWorkRoute
  prksPublishWorkRouteProjection: typeof publishWorkRouteProjection
  prksReplaceWorkRoutePlacement: typeof replaceWorkRoutePlacement
  prksWorkOpenShouldRecord: typeof workOpenShouldRecord
}

const root = globalThis as WorkRouteGlobal
root.prksMergedWorkTarget = mergedWorkTarget
root.prksProjectWorkRoute = projectWorkRoute
root.prksPublishWorkRouteProjection = publishWorkRouteProjection
root.prksReplaceWorkRoutePlacement = replaceWorkRoutePlacement
root.prksWorkOpenShouldRecord = workOpenShouldRecord

export {
  mergedWorkTarget,
  projectWorkRoute,
  publishWorkRouteProjection,
  replaceWorkRoutePlacement,
  workOpenShouldRecord,
}
