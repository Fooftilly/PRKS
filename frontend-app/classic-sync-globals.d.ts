/* Globals the classic durable runtime reads but does not define. Each read is
 * guarded with `typeof`, so each is declared as possibly absent.
 * Checked by tsconfig.classic-sync.json and tsconfig.classic-sync-strict.json. */

/* Coherence markers from frontend/js/api.js. */
declare const prksMarkResearchGraphCoreChanged: (() => void) | undefined
declare const prksMarkFoldersDomainChanged: (() => void) | undefined
declare const prksMarkWorkBrowseDisplayChanged: (() => void) | undefined
declare const prksMarkWorksBrowseChanged: (() => void) | undefined
declare const prksMarkRecentlyAddedChanged: (() => void) | undefined

/* Node, where the self-tests load these files as CommonJS modules. */
declare const Buffer: { byteLength(text: string, encoding: 'utf8'): number } | undefined
declare const require: ((id: string) => unknown) | undefined

/* eslint-disable no-var -- only a `declare var` global is a property of globalThis, which these scripts read through `root`. */
/* Coherence hooks from offline-runtime.js and work-lifecycle-state.js. */
declare var prksOfflineReconcileMergedWork: ((ids: PrksMergedIds) => boolean | Promise<boolean>) | undefined
declare var prksOfflineReconcileMergedPerson: ((ids: PrksMergedIds) => boolean | Promise<boolean>) | undefined
declare var prksArmLiveWorkLifecycleHydration: (() => void) | undefined
