/// <reference types="vite/client" />

/** The document of a Passage, and its first line in page space. */
interface PassageJumpSource {
  /** The Passage, for a file that has no pages. */
  passage?: string
  source_sha256?: string | null
  base_document_version?: string
  rect?: number[]
}

/** What the reader says at a saved Passage. An action can answer with the next notice. */
type StoredAnnotation = import('./src/features/book/highlights').StoredAnnotation
type AnnotationRuntime = import('./src/features/book/highlights').AnnotationRuntime
type AnnotationBase = import('./src/features/book/highlights').AnnotationBase

interface PassageNotice {
  message: string
  actions: { label: string; run: () => PassageNotice | null | Promise<PassageNotice | null> }[]
}

interface TagsMutationOutcome {
  ok?: boolean
  reason?: string
}

interface PrksPromptTextOptions {
  title: string
  message?: string
  /** See `ModalPromptOptions`. */
  requiredField?: string
  defaultValue?: string
  multiline?: boolean
  /** See `ModalPromptOptions`. */
  unsaved?: boolean
  okLabel?: string
}

interface PrksConfirmDestructiveOptions {
  title: string
  message: string
  confirmLabel?: string
}

interface PrksAlertOptions {
  title: string
  message: string
}

interface PrksNavigateOptions {
  replace?: boolean
  tabId?: string
  target?: string
  /** With `target: 'new-tab'`: the new tab comes to the front. */
  activate?: boolean
  /** With `target: 'tile'`: the tab that shows the page, before it loads. */
  onTab?: (tabId: string) => void
}

/**
 * Globals that classic scripts (`frontend/js/`) publish and Vue reads. Each
 * one MUST have a classic publisher and a Vue reader
 * (`src/bridge-crossings.test.ts`). A Vue read of a window name that no
 * interface here declares fails that test. `unknown` marks a global that its
 * reader looks up by name and checks at run time.
 */
/** One merged pair: a Work merge or a Person merge. */
type MergeAttempt = ({ work_id: string, target_work_id: string } | { person_id: string, target_person_id: string })
  & { attempt_id: string }

/** One Person in one role on one Work. */
interface PrksWorkPersonLink {
  workId: string
  personId: string
  roleType: string
}

interface PrksClassicGlobals {
  prksWorksWithStatus?: () => Promise<{ id?: unknown; title?: unknown; status?: unknown }[]>
  prksPeopleAndWorks?: () => Promise<{ people: Record<string, unknown>[]; works: Record<string, unknown>[] } | null>
  /** Where PRKS serves its copy of a web picture; '' for an address that it does not load. */
  prksRemoteImageSrc?: (url: string) => string
  prksReadWorkMetadataState?: (workId: string) => Promise<unknown>
  prksObservedWorkField?: (workId: string, field: string) => Promise<{ value: string; revision: number } | null>
  prksAcknowledgedWorkFolder?: (workId: string) => Promise<{ folder_id: string; revision: number } | null>
  prksSetWorkFolderDurably?: (workId: string, folderId: string, observed: object, context: unknown) => Promise<unknown>
  prksAcknowledgedWorkPlaylist?: (workId: string) => Promise<{ playlist_id: string; revision: number } | null>
  prksSetWorkPlaylistDurably?: (workId: string, playlistId: string, observed: object, context: unknown) => Promise<unknown>
  prksAcknowledgedPlaylistOrder?: (
    playlistId: string, operations: readonly unknown[],
  ) => Promise<{ work_ids: string[]; revision: number } | null>
  prksPutPlaylistItemBack?: (order: readonly string[], id: string, before: readonly string[]) => string[]
  prksReorderPlaylistItemsDurably?: (playlistId: string, workIds: readonly string[], observed: object) => Promise<unknown>
  prksReadWorkTagOptions?: (workId: string) => Promise<{ value?: unknown } | null>
  prksWorkTagBase?: (options: unknown, tagId: string) => { present: boolean; revision: number }
  /** A Person's link to a Work as the server has it: `state` is the credit name, or null without a link. */
  prksWorkPersonRoleBase?: (
    workId: string, personId: string, roleType: string,
  ) => Promise<{ state: string | null; revision: number } | null>
  prksCreateNoteDurably?: (fields: { title: string; text: string }) => Promise<{ entity_id: string }>
  prksDurableOperationsOrNone?: () => Promise<readonly unknown[]>
  prksAcknowledgedPersonGroupMembership?: (
    groupId: string, personId: string, operations: readonly unknown[],
  ) => Promise<{ present: boolean; revision: number } | null>
  prksSetPersonGroupMemberDurably?: (
    groupId: string, personId: string, present: boolean, observed: object,
  ) => Promise<unknown>
  /** Open pages of a Work show the Folder or Playlist it has now. */
  prksShowPendingWorkPlacement?: (workId: string, part: string) => void
  /** Open pages without an open form show what an undo restored. */
  prksRepaintAfterUndo?: (exceptTabId?: string) => Promise<void> | void
  /** Open pages of a file take one field of it that a read of the server found. */
  prksShowWorkFieldValue?: (workId: string, field: string, value: string) => void
  prksCompareNames: (a: unknown, b: unknown) => number
  prksNameLetter: (name: unknown) => string
  prksNameStart: (name: unknown) => string
  prksNameLetters: readonly string[]
  /** The page's sign-in scope (`frontend/js/browser-scope.js`): its sign-in mode and explicit sign-out. */
  prksBrowserScope?: import('./src/api/account').BrowserScopeSignOut
  /** How many times this browser removed every store of the account `key`; null when it cannot tell. */
  prksScopeRemovalGeneration?: (key: string) => number | null
  /** The page's one message runtime, installed by `frontend/js/i18n.js` (`src/i18n/runtime-entry.ts`). */
  prksI18n?: import('./src/i18n/runtime').PrksI18nRuntime
  /** Shared NFC, whitespace and case folding from research-links.js, loaded before Vue. */
  prksParseResearchMarkup: (text: string) => {
    conceptRefs: { start: number; end: number; name: string }[]
  }
  prksNormalizeConceptKey?: (text: string) => string
  prksCanonicalConceptName: (text: string) => string
  prksNameFilterKey: (text: string) => string
  prksKeySpellings: (key: string) => string[]
  prksKeyHas: (key: string, needle: string) => boolean
  prksKeyStarts: (key: string, needle: string) => boolean
  prksKeyIs: (key: string, needle: string) => boolean
  prksSameSpelling: (a: string, b: string) => boolean
  prksNameHasWords: (name: string, query: string) => boolean
  prksTextsMatch: (texts: readonly string[], query: string) => boolean
  prksNameMatches: (name: string, query: string) => boolean
  prksNameDistance: (name: string, query: string) => number
  prksWholeAuthors?: (work: { linked_people?: unknown; author_text?: unknown; source_kind?: unknown }) => string
  prksWholeAuthorList: (authorText: unknown, linked: readonly string[]) => string[] | null
  prksSimilarNames: <T>(rows: readonly T[], query: string, namesOf: (row: T) => readonly string[]) => T[]
  prksGenerateEntityId: (prefix: string, uuid: () => string) => string
  prksSpelledFirst: <T>(rows: T[], query: string, nameOf: (row: T) => string) => T[]
  prksChangedSpan: (value: string, other: string) => { prefix: string; change: string; suffix: string }
  requestModalClose?: (reason?: string) => boolean
  prksModalHasUnsavedChanges?: (modalId: string) => boolean
  prksDismissModalInnerEscapeLayer?: () => boolean
  prksCloseStandalonePageModal?: (modal: Element) => boolean
  prksWorkspaceSnapshot?: () => { focusedTabId?: string | null } | null | undefined
  /** Named workspaces in `workspace-persistence.js`, the one owner of workspace storage. The list is the page's cached copy. */
  prksListNamedWorkspaces?: () => import('./src/features/workspaces/named').NamedWorkspaceSummary[]
  prksReadNamedWorkspace?: (
    id: string,
  ) => Promise<(import('./src/workspace/persisted').NamedWorkspace & { readonly revision?: number }) | null>
  prksSettleNamedWorkspace?: (id: string) => Promise<boolean>
  prksSaveNamedWorkspace?: (
    name: string,
    state: unknown,
    options?: { id?: string },
  ) => Promise<import('./src/features/workspaces/named').NamedWorkspaceWrite>
  prksRenameNamedWorkspace?: (
    id: string,
    name: string,
  ) => Promise<import('./src/features/workspaces/named').NamedWorkspaceWrite>
  prksDuplicateNamedWorkspace?: (
    id: string,
    name: string,
  ) => Promise<import('./src/features/workspaces/named').NamedWorkspaceWrite>
  prksDeleteNamedWorkspace?: (id: string) => Promise<import('./src/features/workspaces/named').NamedWorkspaceWrite>
  prksSubscribeNamedWorkspaces?: (listener: () => void) => () => void
  prksFlushWorkspacePersistence?: () => Promise<boolean>
  prksSetNamedWorkspaceArchived?: (
    id: string,
    archived: boolean,
  ) => Promise<import('./src/features/workspaces/named').NamedWorkspaceWrite>
  prksSetNamedWorkspaceLocked?: (
    id: string,
    locked: boolean,
  ) => Promise<import('./src/features/workspaces/named').NamedWorkspaceWrite>
  prksActiveNamedWorkspaceId?: () => string | null
  prksSetActiveNamedWorkspace?: (
    id: string | null,
    options?: { restore?: boolean; revision?: number; archives?: number },
  ) => Promise<boolean>
  /** `api.js`: the routes whose record the server reports deleted. */
  prksWorkspaceMissingRoutes?: (routes: string[]) => Promise<string[]>
  /** `workspace-tabs.js`: replaces the open layout after the leave checks; false when refused. */
  prksWorkspaceApplyLayout?: (
    layout: import('./src/workspace/persisted').PersistedWorkspace,
    current?: () => boolean | Promise<boolean>,
    committed?: () => void,
    owned?: () => boolean,
  ) => Promise<boolean>
  /** `workspace-tabs.js`: runs `commit` after every mounted tab may be left; false when one refuses. */
  prksWorkspaceLeaveAll?: (commit: () => Promise<boolean>) => Promise<boolean>
  /** `workspace-persistence.js`: the id of every named workspace of this page's scope; null when unreadable. */
  prksSavedWorkspaceIds?: () => Promise<string[] | null>
  prksWorkspaceNotice?: (message: string) => void
  /** Open tabs of these records take their color and symbol. */
  prksWorkspaceLookRecords?: (prefix: '#/folders/' | '#/projects/', rows: readonly { id: string; color?: string; symbol?: string }[]) => void
  /** `ui.js`: whether any feature modal is open. */
  prksAnyModalOpen?: () => boolean
  /** Sanitized `/api/client-errors` reporter from `api.js` (deduped there). */
  prksReportClientError?: (input: { kind: string; source: string; request_id?: string }) => void
  __prksSettingsOpenRequested?: boolean
  /** The languages a file can be written in (`work-metadata-state.js`). */
  PRKS_WORK_LANGUAGES?: readonly string[]
  PRKS_BIBTEX_EXPORT_FIELD_DEFS?: ReadonlyArray<readonly [string, string]>
  prksGetHintsEnabled?: () => boolean
  prksSetHintsEnabled?: (enabled: boolean) => void
  prksApplyHintsPreferenceToDocument?: () => void
  prksCloseHintPopover?: () => void
  prksGetForceMobileEnabled?: () => boolean
  prksApplyForceMobileEnabled?: (enabled: boolean) => void
  prksGetMobileWorkNotesRightEnabled?: () => boolean
  prksSetMobileWorkNotesRightEnabled?: (enabled: boolean) => void
  prksSyncWorkNotesMobileSideClass?: () => void
  prksGetPdfRememberLastPageEnabled?: () => boolean
  prksSetPdfRememberLastPageEnabled?: (enabled: boolean) => void
  prksReadStoredTheme?: () => string
  prksCommitTheme?: (theme: string) => void
  prksLoadAppSettings?: () => Promise<unknown>
  prksRefreshCitationStyle?: () => Promise<void>
  prksPatchAppSettings?: (partial: {
    annotation_author?: string
    bibtex_export_fields?: Record<string, boolean>
    citation_style?: string
    highlight_meanings?: import('./src/api/generated/openapi').HighlightMeaning[]
  }) => Promise<unknown>
  prksSetAnnotationAuthorCache?: (value: string) => void
  prksSetBibtexExportFieldsCache?: (value: Record<string, boolean>) => void
  __prksAnnotationAuthor?: string
  __prksBibtexExportFields?: Record<string, boolean> | null
  prksSetCitationStyleCache?: (style: string) => void
  /** The Library's default citation style id (`/api/settings` `citation_style`). */
  __prksCitationStyle?: string
  prksLoadOfflineCacheStatus?: () => Promise<void> | void
  prksOfflineClearCache?: () => Promise<boolean>
  prksStartBackupProgress?: (signal: AbortSignal, withoutRecordings?: boolean) => Promise<ReadableStreamDefaultReader<Uint8Array>>
  prksRefreshOpenPages?: () => void
  prksOfflineMarkRecordsAdded?: () => void
  prksOfflineMarkNoteTemplatesChanged?: () => void
  prksStageBackup?: (file: File) => Promise<{
    token?: string
    summary?: Record<string, unknown>
    warnings?: string[]
  }>
  prksRestoreBackup?: (token: string) => Promise<{ warnings?: string[]; files_left_out?: number }>
  /** `navigator.credentials.get` for server request options, answered as JSON (`frontend/js/sign-in.js`). */
  prksGetPasskey?: (options: Record<string, unknown>, signal?: AbortSignal) => Promise<Record<string, unknown>>
  /** `navigator.credentials.create` for server creation options, answered as JSON (`frontend/js/sign-in.js`). */
  prksCreatePasskey?: (options: Record<string, unknown>) => Promise<Record<string, unknown>>
  /** Spends the owner's one-time code of first-run setup on a passkey (`frontend/js/sign-in.js`). */
  prksCreateOwnerPasskey?: (fetchImpl: typeof fetch, code: string, password: string) => Promise<
    | { ok: true; recoveryCodes: string[] | null; login: string }
    | { ok: false; error: string; reason?: string | null }
  >
  /** The fixed message for a refused `prksCreateOwnerPasskey`. */
  prksSetupMessage?: (result: { ok: boolean; error?: string; reason?: string | null }) => string
  /** Why a WebAuthn call failed: `passkey_unsupported` or `passkey_cancelled`. */
  prksPasskeyFailure?: (error: unknown) => 'passkey_unsupported' | 'passkey_cancelled'
  /** Copy, download and print a new set of recovery codes (`frontend/js/sign-in.js`). */
  prksCopyRecoveryCodes?: (codes: readonly string[]) => Promise<void>
  prksDownloadRecoveryCodes?: (codes: readonly string[], login: string) => void
  prksPrintRecoveryCodes?: (codes: readonly string[], login: string) => void
  prksForgetPrintedRecoveryCodes?: () => void
  prksReindexPdfText?: () => Promise<Record<string, unknown>>
  prksRequestCoordinatorSnapshot?: () => {
    counts?: Record<string, unknown>
    current?: Record<string, unknown>
    peaks?: Record<string, unknown>
    waits?: Record<string, unknown>
  } | null
  prksResetRequestCoordinatorDiagnostics?: () => void
  PRKS_REQUEST_MAX_READS?: number
  prksAbstractExcerpt?: (value: unknown) => string
  prksDocTypeMeta?: (docType: unknown) => { value: string; label: string; color?: string; border?: string }
  prksWorkBrowseModeToggleHtml?: (hiddenId?: string) => string
  prksWorkBrowseCollectionClass?: (extraClass?: string) => string
  prksBindWorkBrowseMode?: (root: ParentNode | null) => void
  prksTagSearchIconHtml?: () => string
  prksInitLazyWorkThumbs?: (root: ParentNode | null) => void
  prksWorkSelectionDecorate?: () => void
  prksRegisterWorkThumbUrl?: (workId: string, rawSrc: string) => string
  prksRefreshIcons?: (root: ParentNode | Document | null) => void
  prksBindAutosizeTextareas?: (root: ParentNode | null) => void
  prksAutosizeTextarea?: (field: HTMLTextAreaElement) => void
  prksProgressStatusIconHtml?: (status: string, opts?: { className?: string; size?: string | number }) => string
  initPrksDocTypeMenu?: (hiddenInputId: string, opts?: { disabled?: boolean; selectedValue?: string; first?: readonly string[] }) => void
  prksNormalizeDocType?: (docType: unknown) => string
  PRKS_DOC_TYPES?: readonly { readonly value: string; readonly label: string; readonly color: string; readonly border: string }[]
  prksSaveWorkMetadataEdits?: (workId: string) => Promise<void>
  prksSaveWorkSource?: (workId: string) => void
  prksCancelWorkMetaEdit?: () => void | Promise<void>
  prksBindPrivateNotesField?: (entityType: string, entityId: string, owner?: object) => void
  prksEnsureWorkPrivateNoteSession?: (
    owner: object,
    workId: string,
    initialText: string,
  ) => { text: string; retired?: boolean } | null
  prksPrivateNotesTextForEntity?: (entityType: string, entityId: string, serverText: string) => string
  prksResolveWorkMetadataFieldConflict?: (opId: string, apply: boolean, group: string) => void
  prksResolveWorkSourceConflict?: (opId: string, apply: boolean) => void
  prksReloadTagsVocabulary?: (
    owner: object,
    generation: number,
  ) => Promise<boolean>
  prksTagsAddAlias?: (tagId: string, alias: string) => Promise<TagsMutationOutcome>
  prksTagsRemoveAlias?: (tagId: string, alias: string) => Promise<TagsMutationOutcome>
  prksTagsCreate?: (name: string, known: readonly unknown[]) => Promise<TagsMutationOutcome>
  prksTagsQueueChanged?: (owner: object, generation: number) => Promise<void>
  prksTagsSetField?: (tagId: string, field: 'name' | 'color', value: string, base: { value: string; revision: number }, ownEdits: Map<string, string>) => Promise<TagsMutationOutcome>
  prksTagsDelete?: (tagId: string, name?: string) => Promise<TagsMutationOutcome>
  prksTagsMerge?: (sourceId: string, targetId: string) => Promise<TagsMutationOutcome>
  fetchTags?: (options?: { used?: boolean; signal?: AbortSignal }) => Promise<unknown>
  prksTagVocabularyMessage?: (error: unknown, action: string) => string
  renderResearchGraph?: (
    container: HTMLElement,
    options?: {
      adoptShell?: boolean
      ctx?: object
      focus?: string
      signal?: AbortSignal
      routeGen?: number
      stale?: () => boolean
      loadSnapshot?: (people: boolean, signal?: AbortSignal) => Promise<unknown>
      onSnapshot?: (result: unknown) => void
    },
  ) => Promise<unknown>
  prksReleaseResearchGraph?: (owner: object) => void
  prksMarkProcessingImportChanged?: () => void
  prksParsePublishedDateInput?: (raw: string) => string
  prksFormatPublishedForDisplay?: (stored: unknown) => string
  prksShowInlineComboboxResults?: (input: HTMLElement, results: HTMLElement) => void
  prksShortcutLetter?: (event: KeyboardEvent) => string
  prksBindComboboxKeys?: (
    input: HTMLInputElement,
    results: HTMLElement,
    options?: {
      enterCreates?: boolean
      onOpen?: () => void
      onEscape?: () => void
    },
  ) => () => void
  prksComboboxRenderEpoch?: (input: HTMLInputElement) => number
  prksComboboxRendered?: (input: HTMLInputElement, epoch: number) => void
  prksTagMatchesQuery?: (tag: { name?: string; aliases?: string[] }, query: string) => boolean
  prksTagExactMatch?: (tag: { name?: string; aliases?: string[] }, query: string) => boolean
  prksTagComboboxLabel?: (tag: { name?: string; aliases?: string[] }, query: string) => string
  personMatchesComboboxQuery?: (person: Record<string, unknown>, query: string) => boolean
  formatPersonComboboxSubtitle?: (person: Record<string, unknown>) => string
  prksWorkHasRoleLink?: (
    roles: Array<{ person_id?: string; role_type?: string }>,
    personId: string,
    roleType: string,
  ) => boolean
  prksOpenCommandPalette?: (options?: {
    scope?: 'all' | 'create'
    navigationTarget?: 'current' | 'new-tab' | 'tile'
    splitPlacement?: { targetLeafTabId?: string; axis?: string; placement?: string } | null
  }) => boolean | void
  prksCloseCommandPalette?: () => void
  prksCommandPaletteClearSearches?: () => void
  prksCommandPaletteView?: () => import('./src/palette/types').PaletteView
  prksCommandPaletteSubscribe?: (
    listener: (view: import('./src/palette/types').PaletteView) => void,
  ) => () => void
  prksCommandPaletteSetQuery?: (raw: string) => void
  prksCommandPaletteHandleKey?: (event: KeyboardEvent) => void
  prksCommandPaletteActivateFromPointer?: (
    index: number,
    event?: import('./src/palette/types').PalettePointerEvent,
  ) => void
  prksParseRoute?: (hash: string) => import('./src/app-shell/chrome').ShellChromeRoute
  prksSidebarHrefForRoute?: (
    route: import('./src/app-shell/chrome').ShellChromeRoute | null,
    originRoute?: { name?: string; canonicalHash?: string; hash?: string } | null,
  ) => string | null
  prksNavDisclosureExpanded?: (
    which: string,
    route: import('./src/app-shell/chrome').ShellChromeRoute | null,
  ) => boolean
  prksNavFamilyForcesOpen?: (
    which: string,
    route: import('./src/app-shell/chrome').ShellChromeRoute | null,
  ) => boolean
  prksWriteNavExpandedPref?: (key: string, on: boolean) => void
  PRKS_NAV_DISCLOSURES?: Record<string, { prefKey: string; listId?: string }>
  __prksShellChrome?: Partial<import('./src/app-shell/chrome').ShellChromeSnapshot>
  prksToggleSidebarDrawer?: (forceOpen?: boolean) => void
  prksOpenSidebarDrawer?: () => void
  prksToggleRightPanelOverlay?: (forceOpen?: boolean) => void
  prksCloseDetailsOverlay?: () => void
  prksWaitForWorkOnServer?: (workId: string) => Promise<boolean>
  prksSetWorkDetailsMode?: (mode: string, focusTarget?: string) => Promise<void>
  prksWorkNotesStartCollapsed?: (workId: string) => boolean
  prksWorkNotesStartAsVideo?: (el: HTMLElement, workId: string) => void
  prksSetWorkLayout?: (layout: import('./src/app-shell/chrome').WorkLayout) => void
  prksStepWorkLayout?: (step: 1 | -1) => import('./src/app-shell/chrome').WorkLayout | null
  prksNavAttentionBadgeHtml?: (options: { count?: number | null; ariaLabel?: string }) => string
  prksRoleTypeIconHtml?: (role: string, opts?: { size?: string; className?: string }) => string
  prksEffectiveFolderDetailWorks?: (folder: unknown) => unknown[]
  prksFolderNavTriggerHtml?: (
    folder: unknown,
    rows: unknown,
    options?: { tabId?: string },
  ) => string
  prksFillFolderDetailTree?: (
    ctx: unknown,
    folder: unknown,
    container: HTMLElement,
    options?: { selectionOnly?: boolean; force?: boolean },
  ) => Promise<void>
  prksCommitFolderDetailSurface?: (
    ctx: unknown,
    folder: unknown,
    container: HTMLElement,
    options?: { preserveFolderWorkspace?: boolean },
  ) => void
  prksCollectFolderDescendantIds?: (folderId: string, rows: readonly { id?: string; parent_id?: string | null }[]) => Set<string>
  prksMountFolderHierarchyNav?: (ctx: unknown, folder: unknown, container: ParentNode | null) => void
  /** `shown` is what the editor opened on; another value by now throws `changed_elsewhere` with `field` and `current`. */
  patchFolder?: (
    folderId: string,
    updates: { title?: string; description?: string; color?: string; symbol?: string },
    options: { shown: { title?: string; description?: string; color?: string; symbol?: string } },
  ) => Promise<void>
  prksShowFolderEdit?: (folderId: string, title?: string) => Promise<void>
  prksDeleteFolderFromDetail?: (folderId: string, still?: () => boolean) => Promise<void>
  prksOpenNewFolderFromDetail?: (folder: Record<string, unknown>, opener?: HTMLElement) => void
  prksOpenNewGroupModalFromGroupsPage?: (owner?: object) => void
  openPersonGroupEdit?: (owner?: object) => void
  closePersonGroupEdit?: (owner?: object) => void
  prksTogglePersonGroupMembersEdit?: (owner?: object) => void
  prksBindPersonGroupDetailChrome?: (owner?: object) => void
  prksHintBtnHtml?: (hintType: string, ariaLabel: string, extraClass?: string) => string
  savePersonGroupEditor?: (
    owner: object | null | undefined,
    groupId: string,
    draft: { name: string; description: string; parent_id: string; parent_name: string },
    baseline: { name: string; description: string; parent_id: string; parent_name: string },
    session: number,
  ) => Promise<{ ok: boolean; quiet?: boolean; kind?: 'conflict' | 'error'; message?: string }>
  deletePersonGroupEditor?: (
    owner: object | null | undefined,
    groupId: string,
    session: number,
  ) => Promise<{ ok: boolean; quiet?: boolean; kind?: 'conflict' | 'error'; message?: string } | undefined>
  prksTabContextIsFocused?: (ctx: unknown) => boolean
  prksApplyPersonOfflineState?: (container: ParentNode | null) => void
  personDateToDisplayFormat?: (stored: string) => string
  personLifespanDisplay?: (person: { birth_date?: string; death_date?: string }) => string
  safeHttpUrl?: (url: string) => string | null
  openPersonProfileEdit?: () => void
  closePersonProfileEdit?: () => void
  prksRefreshPersonDetailMain?: (ctx: unknown) => void
  prksBindPersonProfileDraft?: (
    ctx: unknown,
    personId: string,
    fields: {
      first_name: string
      last_name: string
      aliases: string
      about: string
      birth_date: string
      death_date: string
      image_url: string
      link_wikipedia: string
      link_stanford_encyclopedia: string
      link_iep: string
      links_other: string
    },
    groups: readonly { id?: string; name?: string }[],
    replaceGroups: boolean,
  ) => void
  prksMountPersonProfileGroupPicker?: (ctx: unknown, person: unknown, editor: HTMLElement) => Promise<void> | void
  /** The open edit session and the `image_url` revision it shows; null when that is not known. */
  prksPersonPortraitBase?: (ctx: unknown, personId: string) => Promise<{ session: number; revision: number | null } | null>
  /** That edit session continues from the portrait it stored: no URL, at this revision. */
  prksMovePersonPortraitBase?: (ctx: unknown, personId: string, session: number, revision: number) => void
  prksMarkPersonPortraitDraft?: (ctx: unknown, personId: string, changed: boolean) => void
  /** Published by `offline-runtime.js`: the copies of a Person after a portrait change that the server answered. */
  prksOfflineReadMark?: () => Promise<object>
  prksOfflineReconcilePersonPortrait?: (person: import('./src/api/person-portrait').StoredPortrait, sent?: object | null) => Promise<boolean>
  savePersonProfileDraft?: (
    ctx: unknown,
    personId: string,
    draft: {
      first_name: string
      last_name: string
      aliases: string
      about: string
      birth_date: string
      death_date: string
      image_url: string
      link_wikipedia: string
      link_stanford_encyclopedia: string
      link_iep: string
      links_other: string
    },
    baseline: {
      first_name: string
      last_name: string
      aliases: string
      about: string
      birth_date: string
      death_date: string
      image_url: string
      link_wikipedia: string
      link_stanford_encyclopedia: string
      link_iep: string
      links_other: string
    },
    groupIds: readonly string[],
    baselineGroupIds: readonly string[],
    session: number,
    generation: number,
    recordChanged?: boolean,
  ) => Promise<{ ok: boolean; message: string }>
  prksOpenNewPersonModalFromPeoplePage?: (owner?: object) => void
  deletePerson?: (ctx?: unknown, generation?: number) => Promise<void>
  prksTogglePersonWorksEdit?: (ctx?: unknown) => void
  prksRemoveWorkRoleLink?: (link: PrksWorkPersonLink) => Promise<void>
  prksChangeWorkPersonRole?: (link: PrksWorkPersonLink, nextRole: string) => Promise<void>
  prksRemoveWorkTag?: (tagId: string) => Promise<void>
  prksEditRoleCreditOnWork?: (link: PrksWorkPersonLink & { displayName: string; canonicalName: string }) => Promise<void>
  prksPersonViewInGraph?: () => void
  prksFolderLibraryCatalogGlanceParts?: (folders: unknown) => Array<string | null>
  prksScheduleFolderLibraryGlance?: (
    root: ParentNode | HTMLElement,
    options?: {
      folders?: unknown[]
      recentlyAddedWorks?: unknown[] | null
      onParts?: (parts: readonly unknown[]) => void
    },
  ) => void
  prksPublishFolderDashboardState?: (state: {
    container?: HTMLElement | null
    vueOwned?: boolean
    recentlyAddedLoading?: boolean
    recentlyAddedWorks?: unknown[] | null
    switchTab?: (tab: string) => void | Promise<void>
    [key: string]: unknown
  }) => void
  prksUnpublishFolderDashboardState?: (container: HTMLElement) => void
  prksBindFolderOfflineState?: (ctx: unknown, container: HTMLElement) => void
  prksOpenFolderModalFromLibrarySearch?: (query?: string, opener?: HTMLElement) => void
  prksOfflineRecentlyAddedFetch?: () => Promise<{
    source?: string
    value?: unknown
  } | null>
  prksResolveOfflineRecentlyAdded?: (offline: unknown) => unknown[] | null
  prksEffectiveProjectionRows?: (rows: unknown[], domain: string) => unknown[]
  prksOfflineDomainGeneration?: (domain: string) => unknown
  prksRefreshPendingWorkMetadata?: () => Promise<void>
  /** The links between files and people, and the names of people, with the changes that this device still sends. */
  prksRefreshPendingWorkRoles?: () => Promise<unknown>
  prksRefreshPendingPersonNames?: () => Promise<unknown>
  prksEffectiveWorkRolesRows?: <Row extends object>(rows: readonly Row[]) => Row[]
  prksApplyPendingPersonNames?: <Row extends object>(rows: Row[]) => Row[]
  prksHydratePendingWorkMetadata?: () => Promise<void>
  prksEffectiveBrowseRows?: (rows: unknown[], projection: string) => unknown[]
  prksPendingWorkMetadataGeneration?: () => unknown
  /** The URL when a Work thumbnail may load from it, else ''. */
  prksSafeWorkThumbSrc?: (raw: string) => string
  prksWorkSelectionIsActive?: () => boolean
  prksWorkspacePaneFits?: () => boolean
  prksWorkSelectionGetIds?: () => string[]
  prksWorkspaceSplitFits?: () => boolean
  prksWorkspaceNavigate?: (hash: string, options: { target: 'new-tab' | 'tile'; activate?: boolean; title?: string; onTab?: (tabId: string) => void }) => Promise<unknown>
  prksWorkSelectionIsSupportedRoute?: (route: unknown) => boolean
  prksWorkSelectionEnter?: () => void
  prksWorkSelectionToggle?: (workId: string) => void
  prksWorkSelectionExit?: () => void
  prksWorkSelectionSelectAllVisible?: () => void
  prksWorkSelectionClear?: () => void
  prksWorkSelectionOpenSheet?: (kind: import('./src/features/work-selection/selection').SheetKind) => void
  prksWorkSelectionCloseSheet?: () => void
  /** The files of the lists on the page, by id. */
  prksWorkSelectionFiles?: () => ReadonlyMap<string, import('./src/features/work-selection/selection').SelectionFile>
  prksWorkSelectionDrop?: (ids: readonly string[]) => void
  /** Saves a change of several files, tells it with Undo and ends Select mode. `names`: what the message calls the target. */
  prksWorkSelectionSubmitPayload?: (payload: import('./src/features/work-selection/selection').BulkPayload, names?: import('./src/features/work-selection/selection').BulkNames) => Promise<{ ok: boolean; stale: boolean; error?: string } | undefined>
  prksWorkSelectionSubmitFile?: (save: (file: import('./src/features/work-menu/actions').FileSheet, saved: () => void) => Promise<unknown>) => Promise<void>
  /** A dialog covers the page, so keys belong to it. */
  prksWorkSelectionCovered?: () => boolean
  prksFolderPathLabel?: (id: string, folders: ReadonlyMap<string, object>) => string
  prksMoveWorkToPlaylist?: (
    workId: string, playlistId: string, observed: null, still: (() => boolean) | undefined, title: string,
  ) => Promise<import('./src/features/undo/families').ChangeStep | null>
  /** Opens the Folder or Tags sheet of Select mode for one file, which saves the choice itself. */
  prksWorkSelectionOpenFileSheet?: (file: import('./src/features/work-menu/actions').FileSheet, kind: 'folder' | 'tags') => void
  /** Deletes a file from a list, after a question. False: it stays. */
  prksDeleteListedWork?: (work: object, card: HTMLElement) => Promise<boolean>
  prksReleaseLazyWorkThumbs?: (root: ParentNode | null) => void
  /** `returnFocus` names the opener when it no longer holds focus (a busy button). */
  openModal?: (id: string, options?: { returnFocus?: HTMLElement | null; personId?: string }) => void
  /** Shows the sign-in dialog again on a page whose session ended. */
  prksOpenSignIn?: () => void
  __prksFolderDashboardState?: {
    vueOwned?: boolean
    container?: HTMLElement | null
    recentlyAddedLoading?: boolean
    recentlyAddedWorks?: unknown[] | null
    switchTab?: (tab: string) => void | Promise<void>
    [key: string]: unknown
  }
  __prksFolderLibraryBrandHomeReset?: boolean
  prksSync?: {
    subscribe?: (listener: (event?: unknown) => void) => () => void
    store?: {
      listOperations?: () => Promise<unknown>
      /** Changes kept for review after the Library was restored: never sent, kept until the user discards them. */
      listRestored?: () => Promise<unknown>
      /** Changes that `write` starts at once are undos: a refused one is dropped. */
      asUndo?: <T>(write: () => T, how: import('./src/features/undo/families').UndoWrite) => T
      saveWorkMetadataFields?: (workId: string, changes: object, base: object) => Promise<unknown>
      coalesceWorkTag?: (
        workId: string, tagId: string, present: boolean, baseState: boolean, baseRevision: number, tag?: unknown,
      ) => Promise<unknown>
      saveWorkPersonRole?: (workId: string, link: object, observed: object, context: unknown, newPerson?: object, after?: string | null, afterIsUndo?: boolean) => Promise<unknown>
      discardRestored?: (opId: string) => Promise<unknown>
      /** Returns the changes held for the role to the queue. */
      resumeHeld?: () => Promise<number>
    }
    wake?: () => Promise<void>
    /** Replaces or removes a refused operation; a discard stales its cache first. */
    resolveConflict?: (op: unknown, choice: 'apply' | 'discard' | 'adopted') => Promise<void>
    /** Resolves when nothing waits to be sent any more, or after `timeoutMs`. */
    settled?: (timeoutMs: number) => Promise<void>
    /** Tells sync the queue changed. */
    changed?: () => void
  }
  prksReadWorkPassages?: (
    workId: string,
    options?: { requestPolicy?: { dedupe?: boolean } },
  ) => Promise<{ value?: unknown } | null | undefined>
  prksEffectiveWorkPassages?: (rows: unknown, operations: readonly unknown[], workId: string) => unknown
  prksPendingPassages?: (operations: readonly unknown[]) => { titles: ReadonlyMap<string, string>; gone: ReadonlySet<string> }
  prksSavePassageTitleDurably?: (
    passageId: string,
    title: string,
    observed: { value: string; revision: number },
    workId: string,
  ) => Promise<unknown>
  prksDeletePassageDurably?: (passageId: string, context: { work_id: string; label: string }) => Promise<unknown>
  prksWatchPassageSources?: (listener: (workId: string) => void) => () => void
  prksPassageSourceChanged?: (workId: string, assetId?: string) => void
  prksShowWorkPdfPage?: (
    tabId: string, generation: number, workId: string, assetId: string, pageIndex: number,
    source: PassageJumpSource,
  ) => boolean
  prksPassageJumpSource?: (row: object) => PassageJumpSource
  /** `pdf-annotation-state.js`: what a list of highlights tells of an annotation; null for one that marks no text. */
  prksHighlightFields?: (
    annotation: unknown,
  ) => { id: string; comment: string; color: string; meaning: string; place: string } | null
  /** Reads the queue again: its operations, or null when it could not be read. */
  prksRefreshPendingPdfAnnotations?: () => Promise<readonly unknown[] | null>
  prksEffectiveWorkReferences?: (kind: string, value: Record<string, unknown>) => Record<string, unknown>
  prksOfflinePeekEntity?: (kind: string, id: string, domain?: string) => Promise<unknown>
  /** Shows a highlight in the PDF of the pane, else beside its note. */
  prksShowHighlightBeside?: (
    place: { id: string; workId: string; pageIndex: number },
    pane: unknown,
    intent: 'current' | 'background' | 'tile',
  ) => Promise<void>
  prksWorkspaceNavigationIntent?: (event: MouseEvent) => 'current' | 'background' | 'tile' | 'ignore'
  /** Opens the highlights for a text field of the page of this tab; `null` ends them. */
  prksShowHighlightsForField?: (tabId: string | null) => void
  /** The words for a link to a highlight that has none. */
  prksDefaultLabelForPdfAnnId?: (id: string) => string
  prksJumpToPdfAnnotationFromNotes?: (id: string, pane: unknown, intent: 'current' | 'background' | 'tile') => Promise<void>
  prksOpenPassageFromNotes?: (id: string, pane: unknown, intent: 'current' | 'background' | 'tile') => Promise<void>
  prksInsertNoteParagraphs?: (pane: unknown, text: string) => 'caret' | 'end' | ''
  prksOpenPassagePage?: (workId: string, assetId: string, pageIndex: number, source: PassageJumpSource) => void
  prksSetPdfPassageCorrection?: (tabId: string, generation: number, workId: string, assetId: string, passageId: string) => boolean
  prksPdfPassageCorrection?: (tabId: string, generation: number, workId: string) => string
  prksBeginPdfPassageRegion?: (
    tabId: string, generation: number, workId: string, assetId: string, picked?: () => void,
  ) => Promise<string>
  prksCancelPdfPassageRegion?: (tabId: string, generation: number, workId: string, assetId: string) => boolean
  /** Published by `project-state.js`: Research Project overlays over the durable queue. */
  PRKS_PROJECT_INDEX_KIND?: string
  PRKS_PROJECT_INDEX_ID?: string
  PRKS_OFFLINE_DOMAIN_PROJECT_REFERENCES?: string
  PRKS_OFFLINE_DOMAIN_PROJECTS?: string
  prksChangesProjectLinkTargets?: (op: { operation: string; payload?: unknown }) => boolean
  prksIsLivePendingWorkCreation?: (workId: string) => boolean
  prksProjectOperations?: () => Promise<import('./src/features/projects/records').ProjectOperation[]>
  prksProjectIdOfOperation?: (op: unknown) => string | null
  /** What an acknowledgement does to a held Project: `keep`, `write` or `drop`, with the copy to show. */
  prksPlanProjectAcknowledgement?: (
    held: import('./src/api/projects').ProjectDetail | null,
    op: unknown,
    ack: unknown,
    readFirst: boolean,
  ) => { action: 'keep' | 'write' | 'drop'; value: import('./src/api/projects').ProjectDetail | null }
  prksPlanProjectIndexAcknowledgement?: (
    rows: readonly import('./src/api/projects').ProjectSummary[],
    op: unknown,
    ack: unknown,
    readFirst: boolean,
    detailPlan: unknown,
  ) => { action: 'keep' | 'write' | 'drop'; value: import('./src/api/projects').ProjectSummary[] }
  prksEffectiveProjectDetail?: (
    detail: import('./src/api/projects').ProjectDetail | null,
    projectId: string,
    operations: readonly unknown[],
  ) => import('./src/api/projects').ProjectDetail | null
  prksEffectiveProjects?: (
    rows: readonly import('./src/api/projects').ProjectSummary[],
    operations: readonly unknown[],
  ) => import('./src/api/projects').ProjectSummary[]
  prksEffectiveProjectReferences?: (
    rows: readonly import('./src/api/projects').ProjectReference[],
    target: { type: string; id: string },
    operations: readonly unknown[],
    known: {
      get(projectId: string): { title: string; state: string; questions?: readonly unknown[] } | null
      before?(projectId: string, op: unknown): { questions?: readonly unknown[] } | null
    },
  ) => import('./src/api/projects').ProjectReference[]
  /** Published by `offline-runtime.js`: the server's answer, or the cached copy when PRKS does not answer. */
  prksOfflineReadEntity?: (
    kind: string,
    id: string,
    path: string,
    options?: { signal?: AbortSignal; preferCacheWhenOffline?: boolean; validate?: (value: unknown) => unknown; domain?: string; requestPolicy?: { dedupe?: boolean } },
  ) => Promise<{ value: unknown; source: 'server' | 'cache' | 'unavailable' }>
  prksOfflineReadList?: (
    listKey: string,
    path: string,
    options?: { signal?: AbortSignal; preferCacheWhenOffline?: boolean; validate?: (value: unknown) => boolean; domain?: string },
  ) => Promise<{ value: unknown; source: 'server' | 'cache' | 'unavailable' }>
  /** Published by `note-state.js`: free Notes, with the changes this device has not sent. */
  prksIsNoteId?: (id: unknown) => boolean
  prksBuildWikiAutocompleteNoteList?: (notes: readonly { id: string; title: string }[]) => unknown
  prksIsNoteList?: (value: unknown) => boolean
  prksIsNoteShape?: (value: unknown, noteId: string) => boolean
  prksEffectiveNotes?: (
    rows: readonly import('./src/features/notes/records').NoteRow[], operations: readonly unknown[],
  ) => import('./src/features/notes/records').NoteRow[]
  prksAcknowledgedNote?: (
    note: import('./src/features/notes/records').NoteRecord | null, operations: readonly unknown[], noteId: string,
  ) => import('./src/features/notes/records').NoteRecord | null
  prksEffectiveNoteFields?: (note: { id: string; title: string; text: string }, operations: readonly unknown[]) => { title: string; text: string }
  prksNoteIsGone?: (operations: readonly unknown[], noteId: string) => boolean
  prksNoteName?: (note: { title?: string; text?: string; excerpt?: string }) => string
  /** Null when the queue cannot be read. */
  prksNoteOperations?: () => Promise<import('./src/features/notes/records').NoteOperation[] | null>
  prksPlainNoteText?: (text: string) => string
  prksNoteAsWork?: (note: import('./src/features/notes/records').NoteRecord) => Record<string, unknown>
  prksCreateNoteDurably?: (fields: { title: string; text: string }) => Promise<{ entity_id: string }>
  prksSaveNoteTitleDurably?: (
    noteId: string, title: string, observed: { value: string | null; revision: number },
  ) => Promise<{ op_id: string } | null>
  prksDeleteNoteDurably?: (noteId: string, label: string) => Promise<unknown>
  PRKS_OFFLINE_DOMAIN_NOTES?: string
  PRKS_OFFLINE_NOTES_LIST_KEY?: string
  prksRetitleRecordRoute?: (hash: string, title: string, gone?: boolean) => void
  prksLinksOfNoteText?: (ctx: object, text: string) => import('./src/features/notes/links').NoteLink[]
  prksRefusedChange?: (op: unknown) => { what: string; why: string }
  /** The text a kept change carries, for copying out. */
  prksChangeText?: (op: unknown) => string
  /** A queued note left the queue: a clean editor that shows its text takes the server's note. */
  prksResearchNotesConflictDiscarded?: (op: unknown) => void
  prksWorkPrivateNoteConflictDiscarded?: (op: unknown) => void
  /** True when the account is a Reader of the Library (`browser-scope.js`). */
  prksLibraryReadOnly?: () => boolean
  prksRenderTabRoute?: (ctx: unknown, hash: string, options?: { leaveApproved?: boolean; internalRefresh?: boolean }) => Promise<unknown>
  prksApplyPdfAnnotationCapability?: (ctx: unknown, runtime: unknown) => Promise<unknown>
  prksRefusedEdit?: (op: unknown) => boolean
  prksServerRuleRefusal?: (operation: string, payload: Record<string, unknown>) => string | null
  prksCreateConceptFlow?: (
    initialName?: string,
    ownerOpts?: {
      tabId?: string
      generation?: number
      isCurrent?: (generation: number) => boolean
      /** Shows the record in place of the pane of `tabId`. */
      open?: (hash: string) => void
    },
  ) => Promise<unknown>
  prksResearchMarkdownHtml?: (text: string) => string
  prksSanitizeMarkdownPreviewHtml?: (html: string) => string
  prksEscapeHtml?: (value: unknown) => string
  prksPageHeaderIconHtml?: (name: string, record?: { color?: unknown; symbol?: unknown } | null) => string
  prksIcon?: (
    name: string,
    options?: { size?: string | number; className?: string },
  ) => string
  prksPromptTextDialog?: (opts: PrksPromptTextOptions) => Promise<string | null>
  /** True while the modal host shows a confirm, alert or prompt (`ui.js`). */
  prksIsModalConfirmOpen?: () => boolean
  /** True while the modal host shows the unsaved-changes prompt (`ui.js`). */
  prksIsModalUnsavedConfirmOpen?: () => boolean
  prksConfirmDestructive?: (opts: PrksConfirmDestructiveOptions) => Promise<boolean>
  prksAlertDialog?: (opts: PrksAlertOptions) => Promise<void>
  /** One record as its own page shows it, with unsent changes (`app.js`). */
  prksRecordPreview?: (
    kind: import('./src/features/link-card/records').LinkedKind, id: string, signal: AbortSignal,
  ) => Promise<{ record: Record<string, unknown> | null; gone: boolean }>
  /** False where the window is too narrow for two panes (`workspace-tabs.js`). */
  prksWorkspaceSplitFits?: () => boolean
  /** The page that the PDF of this pane shows, and its printed number; null without a PDF. */
  prksPdfPageNow?: (ctx: unknown) => { page: number; label: string } | null
  /** Shows a page, from 1. False when the pane has no PDF. */
  prksShowPdfPage?: (ctx: unknown, page: number) => boolean
  prksInsertNotesMarkup?: (cm: unknown, markup: string) => void
  prksInsertPlaceInNotes?: (el: Element, workId: string) => void
  prksInsertPictureInNotes?: (el: Element, workId: string, picture: File, at: number) => void
  prksNavigate?: (hash: string, options?: PrksNavigateOptions) => void
  prksContextFromElement?: (element: Element | null) => {
    tabId: string
    root?: HTMLElement
    lastResolvedRoute?: { name?: string; params?: Readonly<Record<string, string>>; canonicalHash?: string } | null
    getResource?: (name: string) => unknown
  } | null
  prksGraphFocusHash?: (kind: string, id: string) => string
  prksTabContextOwnsEntityRoute?: (
    ctx: unknown,
    generation: number,
    entityType: string,
    entityId: string,
    routeName: string,
  ) => boolean
  prksPrepareArgumentEdit?: (
    argumentId: string,
    shown: import('./src/features/arguments/types').ArgumentEditorDraft,
  ) => Promise<import('./src/features/arguments/types').ArgumentEditSession>
  prksCommitArgumentEditorDraft?: (
    argumentId: string,
    draft: {
      name: string
      kind: 'argument' | 'stance'
      main_text: string
      targets: Array<{
        type: 'position' | 'argument'
        id: string
        name: string
        kind: string
        verdict_id: string
      }>
      sources: Array<{ work_id: string; work_title: string; pages: string; passage_id: string }>
    },
    session: import('./src/features/arguments/types').ArgumentEditSession,
  ) => Promise<{ id?: string } | null>
  prksArgumentSaveMessage?: (err: unknown, fallback: string) => string
  deleteArgument?: (id: string, label?: string) => Promise<{ status?: string } | unknown>
  /** False when the Argument already has the Passage as a source. */
  addArgumentSource?: (id: string, source: { work_id: string; pages: string; passage_id: string }) => Promise<boolean>
  createArgument?: (body: {
    name: string
    kind?: string
    main_text?: string
    targets?: Array<{ type: string; id: string; verdict_id: string }>
    sources?: Array<{ work_id: string; pages?: string; passage_id?: string }>
  }) => Promise<{ id?: string } | null>
  fetchArguments?: () => Promise<Array<{ id?: string; name?: string; kind?: string; sources?: Array<{ passage_id?: string | null }> }>>
  fetchPositions?: () => Promise<Array<{ id?: string; name?: string }>>
  fetchWorks?: (options?: {
    signal?: AbortSignal
    errorOwner?: object
  }) => Promise<Array<{ id?: string; title?: string }>>
  prksConsumeApiError?: (owner: object) => { message?: string } | null
  prksInferWorkSourceKind?: (work: unknown) => string
  prksOfflineRuntimeState?: () => string
  /** True when the offline runtime refused an online-only write and showed `message`. */
  prksOfflineGuardMutation?: (message: string) => boolean
  prksOfflineRuntimeSubscribe?: (listener: (state: string) => void) => () => void
  prksAlertMessage?: (message: string, title?: string) => Promise<void> | void
  prksApplyPlaylistOfflineState?: (container: ParentNode | null) => void
  prksOpenNewPlaylistModalFromPlaylistsPage?: (owner?: object) => void
  prksTogglePlaylistEdit?: (ctx: unknown) => void
  prksPlaylistGone?: (playlistId: string) => Promise<boolean>
  prksReloadPlaylistDetail?: (ctx: unknown, playlistId: string) => Promise<unknown>
  updatePlaylist?: (
    playlistId: string,
    fields: Record<string, string>,
    options: { base: Record<string, { value: string; revision: number }>; still?: () => boolean },
  ) => Promise<unknown>
  /** Field revisions an edit session saves against, read when Edit opens. Null when unknown. */
  prksPinPlaylistEdit?: (
    playlistId: string,
    shown: Record<string, string>,
  ) => Promise<Record<string, { value: string; revision: number } | null> | null>
  reorderPlaylist?: (playlistId: string, workIds: string[]) => Promise<unknown>
  addWorkToPlaylist?: (playlistId: string, workId: string, still?: () => boolean, title?: string) => Promise<unknown>
  removeWorkFromPlaylist?: (playlistId: string, workId: string) => Promise<unknown>
  deletePlaylistFromDetail?: (
    ctx: unknown,
    playlist: { id: string; title?: string; items?: ReadonlyArray<{ id: string }> },
    generation?: number,
  ) => Promise<void>
  renderPlaylistDetail?: (ctx: unknown, playlist: unknown, container: HTMLElement) => void
  updatePanelContent?: (tab?: string) => void
  prksSaveWorkFieldDurably?: (
    workId: string,
    field: string,
    value: string,
    options?: { label?: string },
  ) => Promise<{ code?: string; error?: string } | null>
  prksOpenResearchPicker?: (opts: {
    title: string
    items: () => Array<{ id: string; label: string; kind: string; pickType: string; haystack: string }>
    mountChoices?: (host: HTMLElement, id: string, type: string, close: () => void) => (() => void) | undefined
    context?: string
    /** Rows that create a record with the typed name. */
    createItems?: (name: string) => Array<{ kind: string; label: string }>
    onCreate?: (name: string, kind: string) => void
    onPick: (id: string, pickType?: string) => void
    /** Called once when the picker closes without a pick. */
    onClose?: () => void
  }) => void
  createPosition?: (body: { name: string; description?: string }) => Promise<{ id?: string } | null>
  /** `shown` is what the editor opened on; another value by now throws `changed_elsewhere` with `current`. */
  updatePosition?: (
    id: string,
    body: { name?: string; description?: string },
    options: { shown: { name?: string; description?: string } },
  ) => Promise<{ id?: string }>
  deletePosition?: (id: string, label?: string) => Promise<{ status?: string } | unknown>
  /** A body with `name` needs the Rename prompt's `identityEdit` session. */
  updateConcept?: {
    (
      id: string,
      body: { description?: string; name?: never },
      options?: { definitionEdit?: import('./src/features/concepts/types').ConceptDefinitionEdit },
    ): Promise<unknown>
    (
      id: string,
      body: { name: string; description?: string },
      options: {
        definitionEdit?: import('./src/features/concepts/types').ConceptDefinitionEdit
        identityEdit: import('./src/features/concepts/types').ConceptAliasesEdit
      },
    ): Promise<unknown>
  }
  prksBeginConceptDefinitionEdit?: (
    conceptId: string,
  ) => Promise<import('./src/features/concepts/types').ConceptDefinitionEdit | null>
  prksBeginConceptAliasesEdit?: (
    conceptId: string,
  ) => Promise<import('./src/features/concepts/types').ConceptAliasesEdit | null>
  deleteConcept?: (id: string, label?: string) => Promise<unknown>
  putConceptAliases?: (
    id: string,
    aliases: string[],
    options: { aliasesEdit: import('./src/features/concepts/types').ConceptAliasesEdit },
  ) => Promise<unknown>
  changeConceptParents?: (id: string, change: { add?: string; remove?: string }) => Promise<unknown>
  fetchArgumentUsage?: (argument: import('./src/features/arguments/types').ArgumentDetail) => Promise<{ mentions: number; responses: number }>
  /** The effective Arguments that cite a Work, or null when this device has no list of them. */
  prksQueuedArgumentChanges?: () => Promise<string>
  prksArgumentsCitingWork?: (workId: string) => Promise<unknown[] | null>
  fetchConceptMentionCount?: (id: string) => Promise<number | null>
  fetchConceptParentChoices?: (id: string) => Promise<import('./src/features/concepts/types').ConceptParentChoice[]>
  __prksPendingPlaylistAttach?: import('./src/features/create-forms/submit').PlaylistPending | null
  __prksPendingWorkFolderAttach?: import('./src/features/create-forms/folder-effects').PendingAttach | null
  __prksReturnToWorkModalAfterPlaylist?: boolean
  allPersons?: import('./src/features/create-forms/new-file/runtime').PersonRow[]
  closeModals?: () => void
  closePdfAnnotationEditor?: (
    ctx: import('./src/features/work/pdf-adapter').WorkPdfOwner,
    options: { annId: string; generation: number; reason: string },
  ) => void
  copyPdfAnnotationWikiLink?: (ctx: import('./src/features/work/pdf-adapter').WorkPdfOwner, annId: string) => Promise<boolean> | boolean
  createFolder?: (title: string, description: string, parentId: string | null) => Promise<string>
  createPlaylist?: (title: string, description: string) => Promise<string | null>
  savePdfAnnotationAsPassage?: (ctx: import('./src/features/work/pdf-adapter').WorkPdfOwner, captured: import('./src/features/work/pdf-adapter').WorkPdfAnnotationPopupCapture) => Promise<boolean>
  deletePdfAnnotationFromEditor?: (ctx: import('./src/features/work/pdf-adapter').WorkPdfOwner, captured: import('./src/features/work/pdf-adapter').WorkPdfAnnotationPopupCapture) => void
  deletePdfAnnotationFromList?: (
    ctx: import('./src/features/work/pdf-adapter').WorkPdfOwner,
    annId: string,
  ) => Promise<boolean> | boolean
  fetchConcepts?: unknown
  fetchFolders?: () => Promise<import('./src/features/create-forms/folder-rules').FolderTitleRow[] | null>
  fetchPersons?: () => Promise<import('./src/features/create-forms/new-file/runtime').PersonRow[] | null>
  fetchPlaylists?: () => Promise<import('./src/features/create-forms/new-file/runtime').PlaylistRow[] | null>
  fetchWorkDetails?: (workId: string) => Promise<unknown>
  prksStartNotesEditor?: unknown
  jumpToPdfAnnotationFromDrawer?: (ctx: import('./src/features/work/pdf-adapter').WorkPdfOwner, annId: string) => void
  openPdfAnnotationEditorFromDrawer?: (ctx: import('./src/features/work/pdf-adapter').WorkPdfOwner, annId: string) => void
  parsePersonBirthDeathField?: (text: string) => string | null
  patchWorkFolder?: (workId: string, folderId: string, still: () => boolean, title?: string, unlessThere?: boolean) => Promise<unknown>
  personDisplayName?: unknown
  prksApplyOwnedWorkEntity?: unknown
  prksAutosizeTextarea?: (el: HTMLTextAreaElement) => void
  prksBindDrawerWidthSeparator?: unknown
  prksBindRoleCreditPicker?: (prefix: string) => void
  prksBindWorkNotesSync?: unknown
  prksBuildWikiAutocompleteWorkList?: unknown
  prksBuildWikiAutocompletePersonList?: unknown
  prksBuildWikiPersonMap?: unknown
  prksBuildWikiWorkMap?: unknown
  prksCapturedWorkPanelStill?: (pending: import('./src/features/create-forms/folder-effects').PendingAttach | null | undefined) => boolean
  prksCloseAnnotationDrawer?: (ctx: import('./src/features/work/pdf-adapter').WorkPdfOwner) => boolean
  prksConfirmCreateAnotherPerson?: (
    name: string, stillApplies?: () => boolean, openExisting?: (personId: string) => void,
  ) => Promise<boolean>
  prksConfirmDialog?: (options: import('./src/modal/types').ModalConfirmOptions & { title: string; message: string; confirmLabel: string; danger: boolean }) => Promise<boolean>
  prksConfirmUnsavedRouteLeave?: (options: { message: string }) => Promise<boolean> | boolean
  prksCopyTextToClipboard?: (text: string) => Promise<void>
  prksCreatePersonDurably?: unknown
  prksCreatePersonGroupDurably?: unknown
  prksCreateTagDurably?: (body: { name: string; color: string }, known: import('./src/features/create-forms/new-file/runtime').TagRow[]) => Promise<{ entity_id: string }>
  prksCreateWorkDurably?: (
    fields: import('./src/features/create-forms/new-file/runtime').DurableWorkFields,
    options: { tags: Array<{ id: string; name: string }> },
  ) => Promise<{ create?: { entity_id?: string } } | null>
  prksEditorRecovery?: {
    diagnostics?: () => import('./src/lifecycle/editor-recovery/diagnostics').RecoveryDiagnostics | null
    runtime?: () => import('./src/lifecycle/editor-recovery/runtime').EditorRecoveryRuntime | null
  }
  prksEffectiveWorkDetailRoles?: (work: Record<string, unknown>) => Record<string, unknown>
  /** The Work with the metadata edits this device still has to send. */
  /** The whole note of the pane's Work as sanitized HTML, also before its editor started. */
  prksResearchNotesHtml?: (ctx: unknown, work: unknown) => string
  prksEffectiveWorkSync?: (work: Record<string, unknown>) => Record<string, unknown>
  prksEffectiveWorkSource?: unknown
  prksEffectiveWorkTags?: (work: Record<string, unknown>, operations: unknown[]) => object[]
  prksEnsureAllGroupsCache?: unknown
  prksEnsureWorkNotesBase?: unknown
  prksFindPersonInCache?: (personId: string) => import('./src/features/create-forms/new-file/runtime').PersonRow | null
  prksFlushPendingPrivateNotes?: (ctx: unknown) => void
  prksFlushPendingWorkResearchNotes?: (ctx: unknown) => void
  prksFocusedRouteRecord?: () => { name?: string; params?: Record<string, string> } | null
  /** Published by `ui.js`: links a Person to the open Work, and creates a new Person in the same write. */
  prksLinkPersonToOpenFile?: (input: {
    work_id: string
    person: { id: string | number; first_name?: string; last_name?: string; aliases?: string }
    role_type: string
    isNew: boolean
    stillOwns: () => boolean
  }) => Promise<{ code: string }>
  prksFocusedEntity?: (type: string) => Partial<Record<import('./src/features/create-forms/person-template/template').PersonTemplateKey, unknown>> | null
  prksFolderPrivateNotesRecoveryDetails?: import('./src/features/editor-recovery/recovery-presenter').ClassicRecoveryAdapter['details']
  prksFolderPrivateNotesRecoveryDiscard?: import('./src/features/editor-recovery/recovery-presenter').ClassicRecoveryAdapter['discard']
  prksFolderPrivateNotesRecoveryReplace?: import('./src/features/editor-recovery/recovery-presenter').ClassicRecoveryAdapter['replace']
  prksFolderPrivateNotesRecoveryRestore?: import('./src/features/editor-recovery/recovery-presenter').ClassicRecoveryAdapter['restore']
  prksFolderPrivateNotesRecoveryView?: import('./src/features/editor-recovery/recovery-presenter').ClassicRecoveryAdapter['view']
  prksGetFocusedTabContext?: () => unknown
  prksGetMainTabContext?: unknown
  prksGetTabContext?: unknown
  prksOwnerTabContext?: (element: Element) => unknown
  prksHasPendingWorkAnnotationSync?: (ctx?: import('./src/features/work/pdf-adapter').WorkPdfOwner) => boolean
  prksIsAbortError?: unknown
  prksIsSmallScreen?: () => boolean
  prksLayoutAnnotationDrawer?: (ctx: import('./src/features/work/pdf-adapter').WorkPdfOwner) => boolean
  prksLibraryEpochHeaders?: () => Promise<Record<string, string>>
  /** Captured when opening Link file, before the role form reads its catalogues. */
  __prksRoleModalOrigin?: { personId?: string } | null
  prksLinkPersonFromRoleModal?: (input: {
    person_id: string
    work_id: string
    role_type: string
    credit_name: string
  }) => Promise<import('./src/features/create-forms/role-link/save').RoleLinkResult>
  prksMarkArgumentsDomainChanged?: () => void
  prksMarkFoldersDomainChanged?: () => void
  prksMarkPeopleDomainChanged?: () => void
  prksMarkPersonGroupsDomainChanged?: () => void
  prksMarkRecentlyAddedChanged?: () => void
  prksRefreshProcessingNavBadge?: () => Promise<void>
  prksMarkWorkBrowseDisplayChanged?: () => void
  prksMarkWorksBrowseChanged?: () => void
  prksMountPdfPreview?: (
    target: HTMLElement,
    src: string,
    title: string,
    options?: { selectionUses?: { label: string; take: (text: string) => void }[] },
  ) => Promise<{ destroy?: () => void } | null>
  /** Published by `pdf-annotation-reconcile.js`: makes a reader show these annotations. */
  prksReconcileViewerAnnotations?: (viewer: object, annotations: readonly unknown[], options: { knownAbsent: Record<string, number> }) => Promise<unknown>
  /** Published by `components/works-pdf.js`: whether a PDF can be read, asked of the PDF engine. */
  prksInspectPdf?: (source: Blob | string) => Promise<'readable' | 'locked' | 'damaged'>
  prksNoteLibraryEpoch?: (response: Response) => void
  prksOfflineNoteRequestFailure?: unknown
  prksOfflineNoteRequestSuccess?: unknown
  prksOfflinePeopleFetch?: unknown
  prksOfflineRuntimeGeneration?: unknown
  /** Published by `offline-runtime.js`: repairs the cache after a committed merge, durably until it succeeds. */
  prksOfflineSettleMergedWork?: (result: { work_id: string, target_work_id: string }) => Promise<boolean>
  prksOfflineSettleMergedPerson?: (result: { person_id: string, target_person_id: string }) => Promise<boolean>
  prksOfflineOnMergeLearned?: (listener: () => void) => void
  prksOfflineBeginMerge?: (attempt: MergeAttempt) => Promise<boolean>
  prksOfflineAbandonMerge?: (attempt: MergeAttempt) => Promise<void>
  prksOfflineCommitMerge?: (attempt: MergeAttempt) => Promise<boolean>
  prksOfflineHoldMerge?: (attempt: MergeAttempt) => Promise<boolean>
  /** Published by `offline-runtime.js`: drops a cached entity; `refill` reads a Work again from PRKS. */
  prksOfflineMarkEntityChanged?: (kind: 'work', id: string, options: { refill: boolean }) => unknown
  prksOfflineWasGuardRefusal?: (error: unknown) => boolean
  prksOfflineWorksBrowseFetch?: unknown
  prksPersonCanonicalName?: (person: import('./src/features/create-forms/new-file/runtime').PersonRow) => string
  prksPersonGroupSaveMessage?: (error: unknown, action: string) => string
  prksPresentVueRoute?: unknown
  prksPreviewAnnotationDrawerWidth?: (ctx: import('./src/features/work/pdf-adapter').WorkPdfOwner, width: number) => boolean
  prksReadRoleCreditName?: (prefix: string) => string
  prksRefreshFolderPrivateNotesRecovery?: import('./src/features/editor-recovery/recovery-presenter').ClassicRecoveryAdapter['refresh']
  prksRefreshPendingWorkNotes?: () => Promise<unknown>
  prksForEachLiveTabContext?: (visit: (ctx: import('./src/features/work/notes-freshness').NoteOwner) => void) => void
  prksPendingWorkNoteRows?: (workId: string, kind: import('./src/features/work/notes-freshness').NoteKind) => unknown[]
  prksWorkNoteObserved?: (ctx: import('./src/features/work/notes-freshness').NoteOwner, kind: import('./src/features/work/notes-freshness').NoteKind) => import('./src/features/work/notes-freshness').NoteBase | null
  prksTakeNewerResearchNote?: (ctx: import('./src/features/work/notes-freshness').NoteOwner, workId: string, base: import('./src/features/work/notes-freshness').NoteBase) => void
  prksTakeNewerReminders?: (ctx: import('./src/features/work/notes-freshness').NoteOwner, workId: string, base: import('./src/features/work/notes-freshness').NoteBase) => void
  prksRefreshPendingWorkSources?: unknown
  prksRefreshResearchNotesRecovery?: import('./src/features/editor-recovery/recovery-presenter').ClassicRecoveryAdapter['refresh']
  prksRefreshRoleCreditPicker?: (prefix: string, person: import('./src/features/create-forms/new-file/runtime').PersonRow | null) => void
  prksRefreshWorkPrivateNotesRecovery?: import('./src/features/editor-recovery/recovery-presenter').ClassicRecoveryAdapter['refresh']
  prksRememberWorkNotesCanonical?: unknown
  prksRequest?: unknown
  prksResearchNotesRecoveryDetails?: import('./src/features/editor-recovery/recovery-presenter').ClassicRecoveryAdapter['details']
  prksResearchNotesRecoveryDiscard?: import('./src/features/editor-recovery/recovery-presenter').ClassicRecoveryAdapter['discard']
  prksResearchNotesRecoveryReplace?: import('./src/features/editor-recovery/recovery-presenter').ClassicRecoveryAdapter['replace']
  prksResearchNotesRecoveryRestore?: import('./src/features/editor-recovery/recovery-presenter').ClassicRecoveryAdapter['restore']
  prksResearchNotesRecoveryView?: import('./src/features/editor-recovery/recovery-presenter').ClassicRecoveryAdapter['view']
  prksResearchNotesTextForWork?: unknown
  prksNoteLinkReader?: (works: readonly unknown[], persons: readonly unknown[], notes: readonly { id: string; title: string }[],
    knownArguments: readonly unknown[]) => (inner: string) => import('./src/features/note-export/source').NoteLink
  prksNoteForDocument?: (ctx: object) => import('./src/features/note-export/source').NoteSource | null
  prksResolvePersonGroupParent?: (
    parentId: string,
    parentName: string,
    selfId: null,
    stillOwns?: () => boolean,
  ) => Promise<string | undefined>
  prksDestroyWorkNotesEditor?: unknown
  prksWorkNotesMutationAllowed?: unknown
  prksWorkPdfChapters?: unknown
  prksRepaintPdfAnnotationSyncStatus?: unknown
  prksRepaintNoteNames?: unknown
  prksResolveRoleCreditNameForLink?: (prefix: string, personId: string, searchInputId: string) => string
  prksRestoreAnnotationDrawerWidth?: (ctx: import('./src/features/work/pdf-adapter').WorkPdfOwner) => boolean
  prksRestoreResearchNotesRecovery?: unknown
  prksRestoreWorkPrivateNoteRecovery?: unknown
  prksRouteSupportsTile?: (route: string) => boolean
  prksSetPersonCatalogue?: (persons: import('./src/features/create-forms/new-file/runtime').PersonRow[]) => void
  prksSetProcessingAttentionCount?: (count: number | null) => void
  prksSetRoleCreditPickerValue?: (prefix: string, credit: string) => void
  prksShowDuplicateRoleLinkAlert?: (roleType: string) => Promise<void> | void
  prksSyncDenseWorkspaceShell?: (visualTiled: boolean) => void
  prksTabLeave?: { registerProbe?: (probe: import('./src/lifecycle/tab-leave').LeaveProbe) => void }
  prksTakePersonGroupCreateNavigation?: unknown
  prksTakePersonIndexCreateTabId?: () => string
  prksTakePlaylistIndexCreateTabId?: () => string
  prksWaitForPeopleOnServer?: (personIds: string[]) => Promise<boolean>
  prksWaitForTagsOnServer?: (tagIds: string[]) => Promise<boolean>
  prksWorkCreateFailureText?: (errText: string) => string
  prksWorkPrivateNotesRecoveryDetails?: import('./src/features/editor-recovery/recovery-presenter').ClassicRecoveryAdapter['details']
  prksWorkPrivateNotesRecoveryDiscard?: import('./src/features/editor-recovery/recovery-presenter').ClassicRecoveryAdapter['discard']
  prksWorkPrivateNotesRecoveryReplace?: import('./src/features/editor-recovery/recovery-presenter').ClassicRecoveryAdapter['replace']
  prksWorkPrivateNotesRecoveryRestore?: import('./src/features/editor-recovery/recovery-presenter').ClassicRecoveryAdapter['restore']
  prksWorkPrivateNotesRecoveryView?: import('./src/features/editor-recovery/recovery-presenter').ClassicRecoveryAdapter['view']
  prksWorkspaceActivateTab?: (tabId: string) => void
  prksWorkspaceCanAddSecondaryLeaf?: () => boolean
  prksWorkspaceCloseTab?: (tabId: string) => void
  prksWorkspaceContentHostIds?: () => string[]
  prksWorkspaceFocusTab?: (tabId: string) => void
  prksWorkspaceHideLeaf?: (tabId: string) => boolean | Promise<boolean>
  prksWorkspaceMovePane?: (
    sourceTabId: string,
    targetTabId: string,
    axis: string,
    placement: string,
  ) => boolean
  prksWorkspaceOnShellCommit?: (projection: import('./src/workspace-shell/types').WorkspaceProjection) => void
  prksWorkspaceOpenTabMenu?: (tabId: string, event: Event, anchor?: HTMLElement) => void
  prksWorkspacePlaceContentHost?: (tabId: string, slot: HTMLElement) => HTMLElement | null
  prksWorkspaceReleaseContentHost?: (tabId: string) => void
  prksWorkspaceReleaseNestedSeparator?: (container: HTMLElement) => void
  prksWorkspaceReleaseRootSeparator?: (canvas: HTMLElement) => void
  prksWorkspaceReorderTab?: (tabId: string, beforeTabId: string | null) => boolean
  prksWorkspaceSetMainSplitRatio?: (ratio: number, options?: { paint?: boolean }) => void
  prksWorkspaceSetNestedSplitRatio?: (splitId: string, ratio: number, options?: { paint?: boolean }) => void
  prksWorkspaceSplitLeaf?: (
    targetTabId: string,
    axis: string,
    options: { tabId: string; placement: string },
  ) => boolean | Promise<boolean>
  prksWorkspaceSubscribe?: (listener: (projection: import('./src/workspace-shell/types').WorkspaceProjection) => void) => () => void
  prksWorkspaceSyncNestedSeparator?: (
    container: HTMLElement,
    node: import('./src/workspace-shell/types').ProjectionSplit,
    firstEl: HTMLElement,
    secondEl: HTMLElement,
  ) => void
  prksWorkspaceSyncSplitSeparator?: (canvas: HTMLElement, visualTiled: boolean, snap: import('./src/workspace-shell/types').ProjectionState) => void
  prksWorkspaceTabKeydown?: (event: KeyboardEvent) => void
  prksWorkspaceTileTab?: (tabId: string) => void
  prksWorkspaceUnwatchNestedSplit?: (splitId: string) => void
  prksWorkspaceWatchCanvas?: (canvas: HTMLElement) => void
  prksWorkspaceWatchNestedSplit?: (splitId: string, container: HTMLElement) => void
  savePdfAnnotationComment?: (
    ctx: import('./src/features/work/pdf-adapter').WorkPdfOwner,
    text: string,
    captured: import('./src/features/work/pdf-adapter').WorkPdfAnnotationPopupCapture,
  ) => Promise<void> | void
  savePdfAnnotationMeaning?: (
    ctx: import('./src/features/work/pdf-adapter').WorkPdfOwner,
    meaning: import('./src/features/work/highlight-meanings').NamedMeaning | null,
    captured: import('./src/features/work/pdf-adapter').WorkPdfAnnotationPopupCapture,
  ) => Promise<void>
  setupWorkNotesCollapseToggle?: unknown
  setupWorkNotesSplitResize?: unknown
  syncPersonAliasesFromNames?: () => void
  toggleWorkMetaEdit?: unknown
  // The annotations of a Work (`pdf-annotation-state.js`), for the reader of e-books.
  prksRefreshPendingPdfAnnotations?: () => Promise<unknown>
  prksEffectiveWorkAnnotations?: (list: readonly StoredAnnotation[], workId: string, assetId?: string) => StoredAnnotation[]
  prksAcknowledgedPdfAnnotationBase?: (list: readonly StoredAnnotation[], state: unknown, id: string) => AnnotationBase
  prksPdfAnnotationBaseForWrite?: (runtime: AnnotationRuntime, id: string, captured: AnnotationBase, now: AnnotationBase) => AnnotationBase
  prksSavePdfAnnotationDurably?: (
    workId: string, desired: { annotation_id: string; annotation: StoredAnnotation } | null, observed: () => AnnotationBase,
  ) => Promise<unknown>
  prksAdoptPdfAnnotationSnapshot?: (runtime: AnnotationRuntime, snapshot: unknown, docId: string, workId: string, fence: unknown) => boolean
  prksPublishAcknowledgedPdfAnnotations?: (workId: string, snapshot: unknown, state: null, mark: unknown) => Promise<void>
  prksLoadAcknowledgedPdfAnnotationSnapshot?: (workId: string) => Promise<unknown>
  prksPdfAnnotationExportFence?: (runtime: AnnotationRuntime) => unknown
  /** The answers of the server to changes of annotations reach `runtime` until the returned function runs. */
  prksHoldReaderAnnotations?: (runtime: AnnotationRuntime) => () => void
  prksOfflineReadMark?: () => Promise<unknown>
  prksConfirmDeletePdfAnnotation?: () => Promise<boolean>
  // Passages in a reader (`passage-state.js`).
  prksReadAssetPages?: (assetId: string) => Promise<{ value: import('./src/features/book/handle').ShownDocument }>
  prksCreatePassageDurably?: (capture: import('./src/features/book/passages').BookCapture) => Promise<{ entity_id: string }>
  prksWatchPassageMarkers?: (
    workId: string, assetId: string, show: (marks: unknown[]) => void, shown: () => unknown,
  ) => (() => void) & { repaint?: () => void }
  // The reader in `works-pdf.js`.
  prksTakeBookJump?: (owner: import('./src/features/book/handle').BookOwner, workId: string) => { highlight?: string; passage?: string } | null
  /** The color of the pages of every reader on this device, by theme. */
  prksReaderPageColor?: {
    read: () => 'white' | 'warm' | 'dark'
    write: (color: 'white' | 'warm' | 'dark') => void
    subscribe: (listener: () => void) => () => void
  }
  /** The Work and the page (from 0, or NaN) of an annotation, unsent changes included. An empty answer: not known now. */
  prksLocatePdfAnnotation?: (id: string, workId?: string) => Promise<{ workId?: string, pageIndex?: number, missing?: boolean }>
}

/**
 * Globals that Vue publishes (`register*Bridge`, components) for classic
 * scripts. Each one MUST have a Vue publisher and a reader in classic code or
 * in another Vue file. A Vue write of an undeclared window name fails.
 */
interface PrksVueGlobals {
  /** Shows the moving picture of the sign-in page in `place` (`features/reading-room/`). */
  prksMountReadingRoom?: (place: HTMLElement) => void
  /** Whether a key without Ctrl or Alt may be a shortcut (`features/shortcuts/shortcuts.ts`). */
  prksSingleKeyShortcuts?: () => boolean
  prksReadNoteForPage?: (
    noteId: string, signal?: AbortSignal,
  ) => Promise<import('./src/features/notes/records').NotePageRead | null>
  prksNoteRecords?: import('./src/features/notes/records').NoteRecords
  /** Makes an empty Note from the application frame and opens it. */
  prksCreateNoteFlow?: () => Promise<void>
  prksSavedPassageNotice?: (
    pane: import('./src/features/passages/saved').Pane,
    passage: { id: string; work_id: string; quote: string; page_index_start: number; page_index_end: number; page_label_start?: string; page_label_end?: string },
  ) => PassageNotice
  /** Fills the card of a looked-up word (`features/look-up/cards.ts`). The answer empties it. */
  prksOpenLookUp?: (lookUp: import('./src/features/look-up/cards').LookUp) => () => void
  /** Select mode tells its bar and window what to show. */
  prksShowWorkSelection?: (view: import('./src/features/work-selection/selection').SelectionView) => void
  /** The highlight colors with their meanings, for the PDF reader (`features/work/highlight-meanings.ts`). */
  prksHighlightMeanings?: import('./src/features/work/highlight-meanings').HighlightChoice
  /** The browser storage names of the account's copy of them, for the sign-out. */
  prksHighlightMeaningStoredNames?: (key: string) => { keys: string[] }
  /** Where this account stopped in each PDF (`src/features/work/reading-places.ts`). */
  prksReadingPlaces?: import('./src/features/work/reading-places').ReadingPlaces
  prksReadingPlaceStoredNames?: (key: string) => { prefixes: string[] }
  prksTriedManifestStoredNames?: (key: string) => { prefixes: string[] }
  prksActivity?: import('./src/features/activity/activity').OwnActivity
  prksPaletteActions?: () => import('./src/palette/actions').PaletteAction[]
  prksRunPaletteAction?: (id: string) => void
  prksActivityStoredNames?: (key: string) => { prefixes: string[] }
  prksPins?: import('./src/features/pins/pins').OwnPins
  prksPinsStoredNames?: (key: string) => { prefixes: string[] }
  prksPinChangesStoredNames?: (key: string) => { prefixes: string[] }
  prksCreateNoteEditor?: typeof import('./src/note-editor/editor').createNoteEditor
  prksRenderNoteMarkdown?: typeof import('./src/note-markdown/render').renderNoteMarkdown
  prksPlaceOutsideCode?: typeof import('./src/note-markdown/code-blocks').placeOutsideCode
  prksToggleNoteTask?: typeof import('./src/note-markdown/tasks').toggleNoteTask
  prksToggleTaskList?: typeof import('./src/note-markdown/tasks').toggleTaskList
  prksMoveNoteLevel?: typeof import('./src/note-markdown/levels').moveNoteLevel
  prksCanMoveNoteLevel?: typeof import('./src/note-markdown/levels').canMoveNoteLevel
  /** How many notes link to a record; null when this device does not know (`features/note-mentions`). */
  prksCountNoteMentions?: (type: 'work' | 'person' | 'note', id: string) => Promise<number | null>
  /** The links of the notes, or what they open, changed: what was read before is out of date. */
  prksNoteMentionsChanged?: () => void
  prksExpectPlaceOfLink?: (link: HTMLElement, tabId?: string | null, waits?: boolean) => void
  /** What a link in a note says about a place, for the preview (`features/places`). */
  prksPlaceInLink?: (fragment: string) => { fragment: string; kind: 'page' | 'region' | 'time' | 'file' | 'text' | 'tour'; label: string; page?: number; time?: string } | null
  prksFollowPlaceLink?: typeof import('./src/features/places/open').followPlaceLink
  prksMovePlaceToMergedFile?: typeof import('./src/features/places/open').movePlaceToMergedFile
  prksTakePageOnOpen?: typeof import('./src/features/places/open').takePageOnOpen
  prksSayPdfShorter?: (page: number, count: number) => void
  prksTakeFoundInPdf?: (workId: string, tabId: string) => readonly string[] | null
  prksShowExpectedNotePlace?: (workId: string, tabId: string, editor: import('./src/features/work/note-find').NoteEditor, workspace: Element) => void
  /** Saves the status of a file at once, with Undo (`features/work/work-status.ts`). */
  prksSetWorkStatus?: (workId: string, status: string, place: import('./src/features/work/work-status').StatusPlace) => Promise<boolean>
  /** Says what the user just changed and offers Undo. */
  prksShowChange?: (change: import('./src/features/undo/undo').Change) => void
  /** The value the user saw before a change, a queued one included. */
  prksValueBeforeChange?: (scope: import('./src/features/undo/families').ChangeScope, held: import('./src/features/undo/families').ChangeValue) => Promise<Pick<import('./src/features/undo/families').ChangeStep, 'before' | 'waiting' | 'place'>>
  prksApplyNotesRole?: (ctx: unknown) => void
  prksModalHost?: import('./src/modal/types').PrksModalHostApi
  /**
   * Teleport adapter for Folder, Person, Group, and Playlist create forms.
   * Retire when those shells move into ModalHost (#1036).
   */
  prksRefreshFolderModalValidation?: () => Promise<void>
  _personAliasesManual?: boolean
  __prksPerformanceDiagnosticsRequested?: boolean
  prksOpenSettingsToLastCategory?: () => void
  /** True when a Settings page asks before it lets Settings close; it calls `close` after a yes. */
  prksHoldSettingsClose?: (close: () => void) => boolean
  /** Set by the Settings surface. ui.js calls it when the dialogs close. */
  prksSettingsClosed?: () => void
  /** Unsaved Passage titles of a pane, for the copy that the sign-in dialog offers. */
  prksChangedPassageTitles?: (pane: unknown) => string[]
  prksOnWorkList?: (root: Node, come: (list: import('./src/components/work-lists').WorkList) => void) => void
  prksWorkListsIn?: (root: Node | null | undefined) => import('./src/components/work-lists').WorkList[]
  prksVueAcceptWorkMetadataField?: (ctx: object, field: string, value: unknown, replace?: boolean) => boolean
  prksVuePresentRoute?: (request: unknown) => boolean
  prksVueDismissRoute?: (owner: object) => void
  prksVueCloseTagsAliasModal?: (modal?: Element | null) => void
  prksVueCloseTagsMergeModal?: (modal?: Element | null) => void
  prksVueReportTagsRefreshFailure?: (owner: object, message: string) => void
  prksVueClosePublishersAliasModal?: () => void
  /** Installed by the Vue Saved View form (`features/saved-views/SavedViewForm.vue`). */
  prksOpenSavedViewModalFromCurrentSearch?: (hash?: string) => void
  prksOpenSavedViewModalForCurrentView?: () => void
  prksOpenSavedViewModal?: (options?: import('./src/features/saved-views/editor').SavedViewOpening) => void
  /** Saved View records for classic callers (coordinator, modal, palette). Owned by frontend-app. */
  prksSavedViewRecords?: import('./src/features/saved-views/records').SavedViewRecords
  /** A Research Project's title for the coordinator's tab title; `null` when there is none. Owned by frontend-app. */
  prksReadProjectTitle?: (projectId: string, signal?: AbortSignal) => Promise<string | null>
  prksProjectRecords?: import('./src/features/projects/records').ProjectRecords
  /** "Add to Project" in the reader: the capture and its link, after a choice of Project. */
  prksAddPassageToProject?: (capture: import('./src/features/projects/add-to-project').ReaderCapture, workTitle: string, shown?: () => boolean) => Promise<'linked' | 'cancelled' | 'none' | 'unavailable'>
  /** Installed by the Vue Workspaces dialog (`features/workspaces/WorkspacesForm.vue`) for the palette. */
  prksOpenWorkspacesDialog?: () => void
  /** Installed by the Vue merge dialog (`features/work-merge/WorkMergeForm.vue`) for Work detail and the Processing duplicate warning. */
  prksOpenWorkMerge?: (
    work: { id: string, title?: string },
    options?: import('./src/features/work-merge/model').MergeOpening,
  ) => void
  /** Installed by the Vue Person merge dialog (`features/person-merge/PersonMergeForm.vue`) for the Person profile. */
  prksOpenPersonMerge?: (
    person: { id: string, name?: string },
    options?: import('./src/features/person-merge/model').PersonMergeOpening,
  ) => void
  /** Page labels for the PDF reader, and its Page numbering editor. Owned by frontend-app (#446). */
  prksPageLabels?: import('./src/features/page-labels/session').PageLabelsBridge
  /** The window "Download PDF", for Details and the PDF toolbar. */
  prksOpenPdfDownload?: import('./src/features/pdf-download/opening').OpenPdfDownload
  prksSwitchNamedWorkspace?: (id: string) => Promise<unknown>
  prksCycleNamedWorkspace?: (direction: 1 | -1) => Promise<unknown>
  /** Citation copy and export for the selection toolbar. Owned by frontend-app (#41). */
  prksCitations?: import('./src/features/citations/session').CitationsBridge
  prksVueApplyShellChrome?: (snapshot: import('./src/app-shell/chrome').ShellChromeSnapshot) => void
  __prksWorkspaceShellOwned?: boolean
  /** The topmost dialog, menu or covering panel, and its close, for the browser's Back (`src/app-shell/top-layer.ts`). */
  prksTopLayer?: () => HTMLElement | null
  prksCloseTopLayer?: () => void
  openPersonProfileTemplateModal?: () => void
  prksMountWorkDetail?: (
    ctx: import('./src/features/work/session').WorkDetailPresentOwner,
    contentDiv: HTMLElement,
    work: Record<string, unknown> | null,
    request?: import('./src/features/work/detail-lifecycle').WorkDetailMountRequest,
  ) => Promise<boolean>
  prksRefreshWorkHeader?: (ctx: import('./src/features/work/session').WorkDetailPresentOwner, work: Record<string, unknown>) => void
  prksProcessingQueueCount?: (options?: { signal?: AbortSignal }) => Promise<number>
  prksVueApplyWorkMetadataChrome?: (
    ownerTabId: string,
    workId: string,
    groups: readonly (import('./src/features/work/metadata-session').WorkMetadataGroupChrome & { name: string })[],
  ) => boolean
  prksVueCaptureWorkMetaDraft?: (ctx: import('./src/features/work/metadata-session').WorkMetadataOwner | null | undefined) => void
  prksVueCloseRecoveryReview?: (modal?: Element | null) => boolean
  prksVueDismissWorkMetadataEditor?: () => void
  prksVueDismissWorkPanelRead?: () => void
  prksVueDismissWorkPdfAnnotationDrawer?: (ctx?: { tabId?: unknown }) => void
  prksVueDismissWorkPdfAnnotationPopup?: (ctx?: { tabId?: unknown }) => void
  prksVueDismissWorkPrivateNotes?: () => void
  prksVueDismissWorkResearchNotes?: (ctx?: { tabId?: unknown }) => void
  prksVueForgetFolderPrivateNotesRecovery?: () => void
  prksVuePresentFolderPrivateNotesRecovery?: (ctx: import('./src/features/editor-recovery/recovery-presenter').RecoveryOwner, folderId: string) => boolean
  prksVuePresentWorkMetadataEditor?: (ctx: import('./src/features/work/metadata-session').WorkMetadataOwner, sourceKind: string) => boolean
  prksVuePresentWorkPanelRead?: (request: import('./src/features/work/panel-session').WorkPanelReadRequest) => boolean
  prksVuePresentWorkPrivateNotes?: (ctx: import('./src/features/work/private-note-session').WorkPrivateNoteOwner, workId: string) => boolean
  prksVueRefreshWorkPanelRead?: (patch: import('./src/features/work/panel-session').WorkPanelReadRefresh) => boolean
  prksVueSetWorkMetadataFieldError?: (field: string, message: string) => void
  /** The drawer with the highlights for a text field closed. */
  prksVueEndHighlightsField?: () => void
  prksVueSyncHighlightsPanel?: (owner: import('./src/features/highlights/session').HighlightsPane | null, visible: boolean, focusSearch?: boolean) => void
  prksVueSyncWorkPdfAnnotationDrawer?: (ctx: import('./src/features/work/pdf-annotation-drawer').AnnotationDrawerOwner) => boolean
  prksVueSyncWorkPdfAnnotationPopup?: (ctx: import('./src/features/work/pdf-annotation-popup').AnnotationPopupOwner) => boolean
  prksVueUpdateFolderPrivateNotesRecovery?: (ctx: import('./src/features/editor-recovery/recovery-presenter').RecoveryOwner) => void
  prksVueUpdateResearchNotesRecovery?: (ctx: import('./src/features/editor-recovery/recovery-presenter').RecoveryOwner) => void
  prksVueUpdateWorkPrivateNotesRecovery?: (ctx: import('./src/features/editor-recovery/recovery-presenter').RecoveryOwner) => void
  prksVueWorkMetaDraftIsDirty?: (
    draft: Partial<Record<string, unknown>> | null | undefined,
    baseline: Partial<Record<string, unknown>> | null | undefined,
  ) => boolean
  prksVueWorkMetaSessionStill?: (ctx: import('./src/features/work/metadata-session').WorkMetadataOwner | null | undefined, workId: string, session: number) => boolean
  prksVueWorkPdfCommentUnsaved?: (ctx: import('./src/features/work/pdf-annotation-popup').AnnotationPopupOwner) => boolean
  prksVueWorkMetadataEditorOwns?: (ctx: import('./src/features/work/metadata-session').WorkMetadataOwner | null | undefined) => boolean
  prksWorkMetadataGroupFields?: (group: string, sourceKind: string) => readonly string[]
  prksWorkPanelReadOwns?: (ctx: object | null | undefined) => boolean
  /** The rows of Search or jump for a typed DOI or ISBN (`src/features/add-by-identifier/palette.ts`). */
  prksIdentifierRows?: import('./src/features/add-by-identifier/palette').IdentifierRows
  prksWorkspaceCancelActiveDrag?: () => void
  prksWorkspaceInitDrag?: () => void
  /** The page-leave guard (`src/lifecycle/page-leave-guard.ts`) for classic drafts such as the Person profile. */
  prksSyncPageLeave?: (key: string, dirty: boolean, stillDirty: () => boolean) => void
  prksReleasePageLeave?: (key: string) => void
  prksReleasePageLeaveTab?: (tabId: string) => void
  prksTabHasUnsavedEdit?: (tabId: string) => boolean
  /** Done of a Playlist with unsaved fields (`src/features/playlists/leave.ts`): saves them and answers true. */
  prksSavePlaylistEditForm?: (ctx: unknown) => boolean
  prksVueSyncWorkMetadataLeaveGuard?: (ctx: import('./src/features/work/metadata-session').WorkMetadataOwner | null | undefined) => void
}

/** Globals that a vendor script in `frontend/vendor/` defines, read by Vue. */
interface PrksVendorGlobals {
  /** Loaded with the first formula of a note. */
  katex?: { render(tex: string, into: HTMLElement, options: Record<string, unknown>): void }
  /** citeproc-js, loaded on first use by `features/citations/engine.ts`. */
  CSL?: unknown
  /** `frontend/vendor/idb/idb.min.js`, loaded before `editor-recovery.js`. */
  idb?: import('./src/lifecycle/editor-recovery/store').IdbApi
  /** `frontend/vendor/barcode-detector/`, loaded by `features/scan/reader.ts` where the browser has no reader of its own. */
  BarcodeDetectionAPI?: import('./src/features/scan/reader').VendoredReader
  /** `frontend/vendor/mediabunny/`, loaded by `features/sound/shape.ts`. */
  Mediabunny?: import('./src/features/sound/shape').SoundReader
  /** `frontend/vendor/openseadragon/`, loaded by `features/pictures/viewer.ts`. */
  OpenSeadragon?: import('./src/features/pictures/viewer').PictureViewerLibrary
  /** Built into some browsers, missing from the DOM types. */
  BarcodeDetector?: import('./src/features/scan/reader').DetectorClass
}

interface Window extends PrksClassicGlobals, PrksVueGlobals, PrksVendorGlobals {}
