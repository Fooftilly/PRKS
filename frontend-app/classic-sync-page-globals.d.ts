/* Page globals the sync and offline runtimes read without a guard.
 * frontend/index.html loads each defining script before the runtime reads
 * it. Checked by tsconfig.classic-sync.json. */
/* eslint-disable no-var -- only a `declare var` global is a property of globalThis, which these scripts read through `root`. */

/* name-order.js. */
declare var prksCompareNames: (a: unknown, b: unknown) => number

/* request-coordinator.js, browser-scope.js, offline-runtime.js, local-store.js. */
declare var prksRequest: (url: string, init?: RequestInit, policy?: PrksRequestPolicy) => Promise<Response>
declare var prksBrowserScope: PrksBrowserScope
declare var prksOfflineRuntimeState: () => string
declare var prksNoteMentionsChanged: (() => void) | undefined
declare var prksOfflineRuntimeSubscribe: (fn: (state: string) => void) => () => void
declare var createPrksLocalStore: () => PrksPageLocalStore

/* The family handlers of the *-state.js scripts. */
declare var prksFolderCreateSyncHandler: PrksSyncHandler
declare var prksFolderFieldSyncHandler: PrksSyncHandler
declare var prksFolderDeleteSyncHandler: PrksSyncHandler
declare var prksWorkFolderSyncHandler: PrksSyncHandler
declare var prksPositionCreateSyncHandler: PrksSyncHandler
declare var prksPositionFieldSyncHandler: PrksSyncHandler
declare var prksProjectCreateSyncHandler: PrksSyncHandler
declare var prksProjectMoveSyncHandler: PrksSyncHandler
declare var prksProjectSyncHandler: PrksSyncHandler
declare var prksPositionDeleteSyncHandler: PrksSyncHandler
declare var prksNoteCreateSyncHandler: PrksSyncHandler
declare var prksNoteFieldSyncHandler: PrksSyncHandler
declare var prksNoteDeleteSyncHandler: PrksSyncHandler
declare var prksPassageCreateSyncHandler: PrksSyncHandler
declare var prksPassageFieldsSyncHandler: PrksSyncHandler
declare var prksPassageDeleteSyncHandler: PrksSyncHandler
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
declare var prksTagFieldSyncHandler: PrksSyncHandler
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

/* Read by offline-runtime.js reconcilers. A reconciler runs only for an ACK
 * sync-runtime.js sends, after every script has loaded. A `typeof` check of
 * one of these serves a Node self-test that loads part of the page. */
declare var PRKS_BYTE_LIMITED_WORK_FIELDS: ReadonlySet<string>
declare var PRKS_PERSON_DISPLAY_FIELDS: readonly string[] | undefined
declare var PRKS_PERSON_GROUP_FIELDS: readonly string[] | undefined
declare var PRKS_PLAYLIST_FIELDS: readonly string[] | undefined
declare var PRKS_POSITION_FIELDS: readonly string[] | undefined
declare var PRKS_SYNCED_WORK_FIELD_PROJECTIONS: Readonly<Record<string, readonly string[]>> | undefined
declare var PRKS_WORK_REFERENCE_KINDS: readonly string[] | undefined
declare var PRKS_WORK_SUMMARY_FIELDS: readonly string[] | undefined
declare var prksCanonicalFolderFieldValue: (field: string, value: string) => string
declare var prksIsWorkMetadataStateShape: (value: unknown, id: string) => value is PrksFieldRevisions
declare var prksIsWorkTagOptionsShape: (value: unknown, id: string) => value is PrksTagOptions
declare var prksIsFolderTagOptionsShape: (value: unknown, id: string) => value is PrksTagOptions
declare var prksWorkFieldToEntity: (field: string, wire: unknown) => unknown
declare var prksWorkFieldPatch: (work: PrksRecord, field: string, entityValue: unknown, revision: number) => PrksRecord
declare var prksMetadataStateAckPatch: (field: string, revision: number, value: unknown) => { value: string; revision: number }
declare var prksWorkReferencePatches: (kind: string, field: string, wireValue: unknown) => PrksWorkReferencePatch[]
declare var prksProjectionFieldPatch: (projection: string, field: string, value: unknown) => PrksRecord | null
declare var prksWorkDetailFieldRevision: (work: PrksRecord, field: string) => number | null
