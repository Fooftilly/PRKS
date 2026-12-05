/* Globals the classic durable runtime reads but does not define. Each read is
 * guarded with `typeof`, so each is declared as possibly absent.
 * Checked by tsconfig.classic-sync.json. */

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

/* Read by offline-runtime.js behind a `typeof` guard. */
declare var createPrksOfflineStore: (() => PrksOfflineStore) | undefined
declare var prksNoteStateShape: ((value: unknown, workId: string) => value is PrksRecord) | undefined
declare var prksPatchWorkDetailRoles: ((work: PrksRow, ack: PrksWorkRoleAck) => PrksRow | null) | undefined
declare var prksFlattenedWorkCredit: ((links: PrksRow[]) => PrksRecord) | undefined
declare var prksMergeRecentOpen: ((rows: unknown, ack: PrksRecentOpenAck) => PrksRow[] | null) | undefined
declare var prksRecentShowsOpen: ((rows: unknown, ack: PrksRecentOpenAck) => boolean) | undefined
declare var prksIsRecentIndexShape: ((value: unknown) => value is PrksRow[]) | undefined
declare var prksMergeCreatedPerson: ((rows: unknown, ack: PrksPersonAck) => PrksRow[] | null) | undefined
declare var prksIsPeopleIndexShape: ((value: unknown) => value is PrksRow[]) | undefined
declare var prksIsPersonShape: ((value: unknown, personId: string) => boolean) | undefined
declare var prksPersonFieldRevisions: ((person: unknown) => Record<string, number> | null) | undefined
declare var prksApplyPlaylistOrder: ((items: unknown, workIds: readonly unknown[]) => PrksRow[]) | undefined
declare var prksArgumentListEditValue: ((name: 'sources' | 'targets', rows: unknown) => string) | undefined
declare var prksMarkWorkRoleDependenciesChanged: ((roleType: string) => void) | undefined
declare var prksAlertMessage: ((message: string, title?: string) => void) | undefined
declare var prksCanonicalWorkSource: ((url: unknown) => { source_url: string } | null) | undefined
declare var prksIsValidYoutubeUrl: ((url: string) => boolean) | undefined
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
declare var prksNewConceptState: ((id: string, concept: PrksRow) => PrksRecord) | undefined
declare var prksNewPlaylistState: ((id: string) => PrksRecord) | undefined
declare var prksNewPersonGroupState: ((id: string) => PrksRecord) | undefined
declare var prksCanonicalPositionFieldValue: ((field: string, value: string) => string) | undefined
declare var prksCanonicalArgumentFieldValue: ((field: string, value: string) => string) | undefined
declare var prksCanonicalPlaylistFieldValue: ((field: string, value: string) => string) | undefined
declare var prksCanonicalPersonGroupFieldValue: ((field: string, value: string) => string) | undefined
declare var prksIsSupportedFolderField: ((field: unknown) => field is string) | undefined
declare var prksIsSupportedPositionField: ((field: unknown) => field is string) | undefined
declare var prksIsSupportedArgumentField: ((field: unknown) => field is string) | undefined
declare var prksIsSupportedConceptField: ((field: unknown) => field is string) | undefined
declare var prksIsSupportedPlaylistField: ((field: unknown) => field is string) | undefined
declare var prksIsSupportedPersonGroupField: ((field: unknown) => field is string) | undefined
declare var prksIsSupportedPersonField: ((field: unknown) => field is string) | undefined
