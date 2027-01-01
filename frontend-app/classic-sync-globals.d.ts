/* Globals the classic durable runtime reads but does not define. Each read is
 * guarded with `typeof`, so each is declared as possibly absent.
 * Checked by tsconfig.classic-sync.json. */

/* Node, where the self-tests load these files as CommonJS modules. */
declare const Buffer: { byteLength(text: string, encoding: 'utf8'): number } | undefined
declare const require: ((id: string) => unknown) | undefined

/* eslint-disable no-var -- only a `declare var` global is a property of globalThis, which these scripts read through `root`. */
/* Coherence hooks from offline-runtime.js and work-lifecycle-state.js. */
declare var prksOfflineReconcileMergedWork: ((ids: PrksMergedIds, op?: PrksSyncOperation) => boolean | Promise<boolean>) | undefined
declare var prksOfflineDiscardOperation: ((op: PrksSyncOperation) => void) | undefined
declare var prksOfflineReconcileMergedPerson: ((ids: PrksMergedIds, op?: PrksSyncOperation) => boolean | Promise<boolean>) | undefined
declare var prksArmLiveWorkLifecycleHydration: (() => void) | undefined

/* Read by offline-runtime.js behind a `typeof` guard. */
declare var createPrksOfflineStore: (() => PrksOfflineStore) | undefined
declare var prksPatchWorkDetailRoles: ((work: PrksRow, ack: PrksWorkRoleAck) => PrksRow | null) | undefined
declare var prksFlattenedWorkCredit: ((links: PrksRow[]) => PrksRecord) | undefined
declare var prksMergeRecentOpen: ((rows: unknown, ack: PrksRecentOpenAck) => PrksRow[] | null) | undefined
declare var prksRecentShowsOpen: ((rows: unknown, ack: PrksRecentOpenAck) => boolean) | undefined
/* request-coordinator.js: true when a caller got the answer of a request another caller started. */
declare var prksResponseIsShared: ((response: unknown) => boolean) | undefined
/* request-coordinator.js: the `startEvidence` policy value of the caller that started a shared request. */
declare var prksSharedResponseStart: ((response: unknown) => unknown) | undefined
declare var prksIsRecentIndexShape: ((value: unknown) => value is PrksRow[]) | undefined
declare var prksMergeCreatedPerson: ((rows: unknown, ack: PrksPersonAck) => PrksRow[] | null) | undefined
declare var prksIsPeopleIndexShape: ((value: unknown) => value is PrksRow[]) | undefined
declare var prksWithPersonField: (person: PrksRow, field: string, value: string) => PrksRow
declare var prksIsPersonShape: ((value: unknown, personId: string) => boolean) | undefined
declare var prksPersonFieldRevisions: ((person: unknown) => Record<string, number> | null) | undefined
declare var prksApplyPlaylistOrder: ((items: unknown, workIds: readonly unknown[]) => PrksRow[]) | undefined
declare var prksArgumentListEditValue: ((name: 'sources' | 'targets', rows: unknown) => string) | undefined
declare var prksAlertMessage: ((message: string, title?: string) => void) | undefined
declare var prksI18n: { t: (key: string, params?: Record<string, unknown>) => string }
declare var prksCanonicalWorkSource: ((url: unknown) => { source_url: string; provider: string } | null) | undefined
declare var prksVideoSites: { videoKeepsDocType(provider: string): boolean } | undefined
declare var PRKS_WORK_STATUSES: readonly string[] | undefined
declare var prksPdfAnnotationsSemanticallyEqual: ((left: object, right: object) => boolean) | undefined
declare var prksCanonicalConceptName: ((text: string) => string) | undefined
declare var prksNormalizeConceptKey: ((text: string) => string) | undefined
declare var prksIsAbortError: ((err: unknown) => boolean) | undefined
declare var prksSyncReconcile: PrksSyncReconcileCore | undefined
declare var prksIsFolderStateShape: ((value: unknown, id: string) => value is PrksFieldRevisions) | undefined
declare var prksIsPositionStateShape: ((value: unknown, id: string) => value is PrksFieldRevisions) | undefined
declare var prksIsArgumentStateShape: ((value: unknown, id: string) => value is PrksArgumentState) | undefined
declare var prksIsConceptStateShape: ((value: unknown, id: string) => value is PrksConceptState) | undefined
declare var prksIsPlaylistStateShape: ((value: unknown, id: string) => value is PrksPlaylistState) | undefined
declare var prksIsPersonGroupStateShape: ((value: unknown, id: string) => value is PrksPersonGroupState) | undefined
declare var prksIsPersonGroupMembershipStateShape: ((value: unknown, id: string) => value is PrksPersonGroupMemberships) | undefined
declare var prksIsWorkFolderStateShape: ((value: unknown, id: string) => value is PrksWorkFolderState) | undefined
declare var prksIsWorkPlaylistStateShape: ((value: unknown, id: string) => value is PrksWorkPlaylistState) | undefined
declare var prksNewFolderState: ((id: string) => PrksRecord) | undefined
declare var prksNewPositionState: ((id: string) => PrksRecord) | undefined
/** `pdf-annotation-state.js`: what a list of highlights tells of an annotation; null for one that marks no text. */
declare var prksHighlightFields:
  | ((annotation: unknown) => { id: string; comment: string; color: string; meaning: string; place: string } | null)
  | undefined
declare var prksPassagesInServerOrder: ((a: PrksRow, b: PrksRow) => number) | undefined
declare var prksNewConceptState: ((id: string, concept: PrksRow) => PrksRecord) | undefined
declare var prksNewPlaylistState: ((id: string) => PrksRecord) | undefined
declare var prksNewPersonGroupState: ((id: string) => PrksRecord) | undefined
/** One step of a Research Project acknowledgement on a cached record (`project-state.js`). */
interface PrksProjectAckPlan { action: string; value: unknown }
declare var PRKS_PROJECT_INDEX_KIND: string | undefined
declare var PRKS_PROJECT_INDEX_ID: string | undefined
declare var prksProjectReferenceChanges: readonly string[] | undefined
declare var prksProjectGraphChanges: readonly string[] | undefined
/** `note-state.js`. */
declare var prksNoteFromOperation: ((op: unknown) => PrksRow | null) | undefined
declare var prksNoteSummary: (note: PrksRow) => PrksRow
declare var prksSortNotes: (rows: readonly PrksRow[]) => PrksRow[]
declare var prksNoteChange:
  ((op: unknown) => { field: 'title' | 'text'; value: string; row: { title?: string; excerpt?: string; updated_at: string } } | null)
  | undefined
declare var prksChangesProjectLinkTargets: ((op: object) => boolean) | undefined
declare var prksChangesProjectGraphTargets: ((op: object) => boolean) | undefined
declare var prksChangesLinkedProjectQuestions: ((op: object) => boolean) | undefined
declare var prksProjectIdOfOperation: ((op: unknown) => string | null) | undefined
declare var prksIsProjectDetailShape: ((value: unknown, id: string) => boolean) | undefined
declare var prksPlanProjectAcknowledgement:
  ((held: unknown, op: unknown, ack: unknown, readFirst: boolean) => PrksProjectAckPlan) | undefined
declare var prksPlanProjectIndexAcknowledgement:
  ((rows: unknown, op: unknown, ack: unknown, readFirst: boolean, detailPlan: PrksProjectAckPlan) => PrksProjectAckPlan)
  | undefined
declare var prksCanonicalPositionFieldValue: ((field: string, value: string) => string) | undefined
declare var prksCanonicalArgumentFieldValue: ((field: string, value: string) => string) | undefined
declare var prksCanonicalPlaylistFieldValue: ((field: string, value: string) => string) | undefined
declare var prksCanonicalPersonGroupFieldValue: ((field: string, value: string) => string) | undefined
declare var prksIsSupportedFolderField: ((field: unknown) => field is string) | undefined
declare var PRKS_FOLDER_SUMMARY_FIELDS: readonly string[] | undefined
declare var prksIsSupportedPositionField: ((field: unknown) => field is string) | undefined
declare var prksIsSupportedArgumentField: ((field: unknown) => field is string) | undefined
declare var prksIsSupportedConceptField: ((field: unknown) => field is string) | undefined
declare var prksIsSupportedPlaylistField: ((field: unknown) => field is string) | undefined
declare var prksIsSupportedPersonGroupField: ((field: unknown) => field is string) | undefined
declare var prksIsSupportedPersonField: ((field: unknown) => field is string) | undefined
