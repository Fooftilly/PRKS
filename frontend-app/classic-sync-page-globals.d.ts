/* Page globals the sync runtime reads without a guard. frontend/index.html
 * loads each defining script before sync-runtime.js, which reads them only
 * when a document exists. Checked by tsconfig.classic-sync-strict.json. */
/* eslint-disable no-var -- only a `declare var` global is a property of globalThis, which these scripts read through `root`. */

/* request-coordinator.js, browser-scope.js, offline-runtime.js, local-store.js. */
declare var prksRequest: (url: string, init?: RequestInit, policy?: unknown) => Promise<Response>
declare var prksBrowserScope: PrksBrowserScope
declare var prksOfflineRuntimeState: () => string
declare var prksOfflineRuntimeSubscribe: (fn: (state: string) => void) => () => void
declare var createPrksLocalStore: () => PrksPageLocalStore

/* The family handlers of the *-state.js scripts. */
declare var prksFolderCreateSyncHandler: PrksSyncHandler
declare var prksFolderFieldSyncHandler: PrksSyncHandler
declare var prksFolderDeleteSyncHandler: PrksSyncHandler
declare var prksWorkFolderSyncHandler: PrksSyncHandler
declare var prksPositionCreateSyncHandler: PrksSyncHandler
declare var prksPositionFieldSyncHandler: PrksSyncHandler
declare var prksPositionDeleteSyncHandler: PrksSyncHandler
declare var prksArgumentCreateSyncHandler: PrksSyncHandler
declare var prksArgumentFieldSyncHandler: PrksSyncHandler
declare var prksArgumentSourcesSyncHandler: PrksSyncHandler
declare var prksArgumentTargetsSyncHandler: PrksSyncHandler
declare var prksArgumentDeleteSyncHandler: PrksSyncHandler
declare var prksConceptCreateSyncHandler: PrksSyncHandler
declare var prksConceptFieldSyncHandler: PrksSyncHandler
declare var prksConceptIdentitySyncHandler: PrksSyncHandler
declare var prksConceptParentsSyncHandler: PrksSyncHandler
declare var prksConceptDeleteSyncHandler: PrksSyncHandler
declare var prksPlaylistCreateSyncHandler: PrksSyncHandler
declare var prksPlaylistFieldSyncHandler: PrksSyncHandler
declare var prksPlaylistOrderSyncHandler: PrksSyncHandler
declare var prksPlaylistDeleteSyncHandler: PrksSyncHandler
declare var prksWorkPlaylistSyncHandler: PrksSyncHandler
declare var prksTagCreateSyncHandler: PrksSyncHandler
declare var prksTagDeleteSyncHandler: PrksSyncHandler
declare var prksTagMergeSyncHandler: PrksSyncHandler
declare var prksWorkTagSyncHandler: PrksSyncHandler
declare var prksFolderTagSyncHandler: PrksSyncHandler
declare var prksWorkOpenSyncHandler: PrksSyncHandler
declare var prksWorkMetadataSyncHandler: PrksSyncHandler
declare var prksWorkSourceSyncHandler: PrksSyncHandler
declare var prksWorkCreateSyncHandler: PrksSyncHandler
declare var prksWorkDeleteSyncHandler: PrksSyncHandler
declare var prksNoteSyncHandler: PrksSyncHandler
declare var prksWorkRoleSyncHandler: PrksSyncHandler
declare var prksPdfAnnotationSyncHandler: PrksSyncHandler
declare var prksPersonSyncHandler: PrksSyncHandler
declare var prksPersonDeleteSyncHandler: PrksSyncHandler
declare var prksPersonMetadataSyncHandler: PrksSyncHandler
declare var prksPersonGroupCreateSyncHandler: PrksSyncHandler
declare var prksPersonGroupFieldSyncHandler: PrksSyncHandler
declare var prksPersonGroupMemberSyncHandler: PrksSyncHandler
declare var prksPersonGroupDeleteSyncHandler: PrksSyncHandler

/* Published by sync-runtime.js. */
declare var createPrksSyncRuntime: (deps: PrksSyncRuntimeDeps) => PrksSyncRuntime
declare var createPrksSyncAckRelay: (scope: PrksAckRelayScope | null | undefined) => PrksSyncRelay | null
declare var createPrksConnectivityGate: (
  subscribe: (fn: () => void) => unknown,
  getState: () => string,
  onObserved?: () => void,
) => () => boolean
declare var prksSync: PrksSyncRuntime
declare var prksSyncOrder: Pick<PrksPageLocalStore, 'readWatermark' | 'operationOrder'>
declare var prksMergeRepairs: {
  record: PrksPageLocalStore['recordMergeRepair']
  list: PrksPageLocalStore['listMergeRepairs']
  clear: PrksPageLocalStore['clearMergeRepair']
}
declare var prksSyncDiagnostics: () => Promise<object>
