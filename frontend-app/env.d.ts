/// <reference types="vite/client" />

interface TagsMutationOutcome {
  ok?: boolean
  reason?: string
}

interface PrksPromptTextOptions {
  title: string
  message?: string
  defaultValue?: string
  multiline?: boolean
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
}

interface Window {
  prksModalHost?: import('./src/modal/types').PrksModalHostApi
  /**
   * Teleport adapter for Folder, Person, Group, and Playlist create forms.
   * Retire when those shells move into ModalHost (#1036).
   */
  prksRefreshFolderModalValidation?: () => Promise<void>
  _personAliasesManual?: boolean
  requestModalClose?: (reason?: string) => boolean
  prksDismissModalInnerEscapeLayer?: () => boolean
  prksCloseStandalonePageModal?: (modal: Element) => boolean
  prksWorkspaceSnapshot?: () => { focusedTabId?: string | null } | null | undefined
  /** Sanitized `/api/client-errors` reporter from `api.js` (deduped there). */
  prksReportClientError?: (input: { kind: string; source: string; request_id?: string }) => void
  prksVueActivatePerformanceDiagnostics?: () => void
  __prksPerformanceDiagnosticsRequested?: boolean
  __prksSettingsOpenRequested?: boolean
  prksOpenSettingsToLastCategory?: () => void
  prksActivateSettingsCategory?: (categoryId: string, options?: { focusTab?: boolean }) => void
  prksSyncSettingsNavOrientation?: () => void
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
  prksPatchAppSettings?: (partial: {
    annotation_author?: string
    bibtex_export_fields?: Record<string, boolean>
    citation_style?: string
  }) => Promise<unknown>
  prksSetAnnotationAuthorCache?: (value: string) => void
  prksSetBibtexExportFieldsCache?: (value: Record<string, boolean>) => void
  __prksAnnotationAuthor?: string
  __prksBibtexExportFields?: Record<string, boolean> | null
  prksSetCitationStyleCache?: (style: string) => void
  /** The Library's default citation style id (`/api/settings` `citation_style`). */
  __prksCitationStyle?: string
  prksLoadOfflineCacheStatus?: () => Promise<void> | void
  prksOfflineClearCache?: () => Promise<void>
  prksStartBackupProgress?: (signal: AbortSignal) => Promise<ReadableStreamDefaultReader<Uint8Array>>
  prksStageBackup?: (file: File) => Promise<{
    token?: string
    summary?: Record<string, unknown>
    warnings?: string[]
  }>
  prksRestoreBackup?: (token: string) => Promise<{ warnings?: string[] }>
  prksReindexPdfText?: () => Promise<Record<string, unknown>>
  prksLinearizeExistingPdfs?: (unlinearizedOnly?: boolean) => Promise<Record<string, unknown>>
  prksRequestCoordinatorSnapshot?: () => {
    counts?: Record<string, unknown>
    current?: Record<string, unknown>
    peaks?: Record<string, unknown>
    waits?: Record<string, unknown>
  } | null
  prksResetRequestCoordinatorDiagnostics?: () => void
  PRKS_REQUEST_MAX_READS?: number
  prksAbstractExcerpt?: (value: unknown) => string
  prksDocTypeBadgeHtml?: (docType: string) => string
  prksWorkBrowseModeToggleHtml?: (hiddenId?: string) => string
  prksWorkBrowseCollectionClass?: (extraClass?: string) => string
  prksBindWorkBrowseMode?: (root: ParentNode | null) => void
  prksTagSearchIconHtml?: () => string
  prksInitLazyWorkThumbs?: (root: ParentNode | null) => void
  prksRegisterWorkThumbUrl?: (workId: string, rawSrc: string) => string
  prksRefreshIcons?: (root: ParentNode | Document | null) => void
  prksBindAutosizeTextareas?: (root: ParentNode | null) => void
  prksProgressStatusIconHtml?: (status: string, opts?: { className?: string; size?: string | number }) => string
  initPrksDocTypeMenu?: (hiddenInputId: string, opts?: { disabled?: boolean; selectedValue?: string }) => void
  prksSaveWorkMetadataFields?: (workId: string, groupName?: string) => void
  prksSaveWorkSource?: (workId: string) => void
  prksCancelWorkMetaEdit?: () => void | Promise<void>
  prksBindPrivateNotesField?: (entityType: string, entityId: string, owner?: object) => void
  prksEnsureWorkPrivateNoteSession?: (
    owner: object,
    workId: string,
    initialText: string,
  ) => { draftText: string; retired?: boolean } | null
  prksPrivateNotesTextForEntity?: (entityType: string, entityId: string, serverText: string) => string
  prksResolveWorkMetadataFieldConflict?: (opId: string, apply: boolean, group: string) => void
  prksResolveWorkSourceConflict?: (opId: string, apply: boolean) => void
  prksVueAcceptWorkMetadataField?: (ctx: object, field: string, value: unknown) => boolean
  prksVuePresentRoute?: (request: unknown) => boolean
  prksVueDismissRoute?: (owner: object) => void
  prksVueCloseTagsAliasModal?: (modal?: Element | null) => void
  prksVueCloseTagsMergeModal?: (modal?: Element | null) => void
  prksVueReportTagsRefreshFailure?: (owner: object, message: string) => void
  prksReloadTagsVocabulary?: (
    owner: object,
    generation: number,
    resume?: {
      aliasTagId?: string | null
      mergeSourceId?: string | null
      mergeTargetId?: string | null
    } | null,
  ) => Promise<boolean>
  prksTagsAddAlias?: (tagId: string, alias: string) => Promise<TagsMutationOutcome>
  prksTagsRemoveAlias?: (tagId: string, alias: string) => Promise<TagsMutationOutcome>
  prksTagsDelete?: (tagId: string) => Promise<TagsMutationOutcome>
  prksTagsMerge?: (sourceId: string, targetId: string) => Promise<TagsMutationOutcome>
  fetchTags?: (options?: { used?: boolean; signal?: AbortSignal }) => Promise<unknown>
  prksTagVocabularyMessage?: (error: unknown, action: string) => string
  prksVueClosePublishersAliasModal?: () => void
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
  prksSegmentedControlHtml?: (
    hiddenId: string,
    ariaLabel: string,
    labels: string[],
    selectedValue: string,
    variant: string,
    options?: { dataField?: string; compact?: boolean; dataRole?: string; withRoleIcons?: boolean },
  ) => string
  prksBindSegmentedHidden?: (hiddenId: string) => void
  prksDocTypeMenuShellHtml?: (prefix: string, selectedValue: string, disabled?: boolean) => string
  prksIsoToDdMmYyyy?: (iso: string) => string
  prksShowInlineComboboxResults?: (input: HTMLElement, results: HTMLElement) => void
  prksHideInlineComboboxResults?: (results: HTMLElement) => void
  prksBindComboboxKeys?: (
    input: HTMLInputElement,
    results: HTMLElement,
    options?: {
      enterCreates?: boolean
      onOpen?: () => void
      onEscape?: () => void
    },
  ) => void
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
  prksTagPlusIconHtml?: () => string
  /** Installed by the Vue Saved View form (`features/saved-views/SavedViewForm.vue`). */
  prksOpenSavedViewModalFromCurrentSearch?: (hash?: string) => void
  prksOpenSavedViewModalForCurrentView?: () => void
  prksOpenSavedViewModal?: (options?: import('./src/features/saved-views/editor').SavedViewOpening) => void
  /** Saved View records for classic callers (coordinator, modal, palette). Owned by frontend-app. */
  prksSavedViewRecords?: import('./src/features/saved-views/records').SavedViewRecords
  /** Citation copy and export for the selection toolbar. Owned by frontend-app (#41). */
  prksCitations?: import('./src/features/citations/session').CitationsBridge
  prksOpenCommandPalette?: (options?: {
    scope?: 'all' | 'create'
    navigationTarget?: 'current' | 'new-tab' | 'tile'
    splitPlacement?: { targetLeafTabId?: string; axis?: string; placement?: string } | null
  }) => boolean | void
  prksCloseCommandPalette?: () => void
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
  prksReadOriginForRoute?: (
    route: import('./src/app-shell/chrome').ShellChromeRoute | null,
  ) => { name?: string; hash?: string; label?: string } | null
  prksNavDisclosureExpanded?: (
    which: string,
    route: import('./src/app-shell/chrome').ShellChromeRoute | null,
  ) => boolean
  prksNavFamilyForcesOpen?: (
    which: string,
    route: import('./src/app-shell/chrome').ShellChromeRoute | null,
  ) => boolean
  prksWriteNavExpandedPref?: (key: string, on: boolean) => void
  PRKS_NAV_DISCLOSURES?: Record<string, { prefKey: string; listId?: string; show?: string; hide?: string }>
  prksSyncSidebarActive?: (route: import('./src/app-shell/chrome').ShellChromeRoute | null) => void
  prksSyncNavDisclosures?: (route?: import('./src/app-shell/chrome').ShellChromeRoute | null) => void
  prksNoteShellChrome?: (patch: Partial<import('./src/app-shell/chrome').ShellChromeSnapshot>) => void
  prksVueApplyShellChrome?: (snapshot: import('./src/app-shell/chrome').ShellChromeSnapshot) => void
  __prksShellChrome?: Partial<import('./src/app-shell/chrome').ShellChromeSnapshot>
  prksToggleSidebarDrawer?: (forceOpen?: boolean) => void
  prksOpenSidebarDrawer?: () => void
  prksToggleRightPanelOverlay?: (forceOpen?: boolean) => void
  prksNavAttentionBadgeHtml?: (options: { count?: number | null; ariaLabel?: string }) => string
  prksRoleTypeIconHtml?: (role: string, opts?: { size?: string; className?: string }) => string
  prksEffectiveFolderDetailWorks?: (folder: unknown) => unknown[]
  prksFolderNavTriggerHtml?: (
    folder: unknown,
    rows: unknown,
    options?: { tabId?: string },
  ) => string
  prksCommitFolderDetailSurface?: (
    ctx: unknown,
    folder: unknown,
    container: HTMLElement,
    options?: { preserveFolderWorkspace?: boolean },
  ) => void
  prksMountFolderHierarchyNav?: (ctx: unknown, folder: unknown, container: ParentNode | null) => void
  prksDeleteFolderFromDetail?: (folderId: string, still?: () => boolean) => Promise<void>
  prksOpenNewFolderFromDetail?: (folder: Record<string, unknown>) => void
  prksOpenNewGroupModalFromGroupsPage?: (owner?: object) => void
  openPersonGroupEdit?: (owner?: object) => void
  closePersonGroupEdit?: (owner?: object) => void
  prksTogglePersonGroupMembersEdit?: (owner?: object) => void
  prksBindPersonGroupDetailChrome?: (owner?: object) => void
  prksSetButtonBusy?: (button: HTMLElement | null, busy: boolean, options?: { busyLabel?: string }) => void
  prksHintBtnHtml?: (hintType: string, ariaLabel: string, extraClass?: string) => string
  savePersonGroupEditor?: (
    owner: object | null | undefined,
    groupId: string,
    draft: { name: string; description: string; parent_id: string; parent_name: string },
    baseline: { name: string; description: string; parent_id: string; parent_name: string },
    session: number,
  ) => Promise<{ ok: boolean; quiet?: boolean; message?: string }>
  deletePersonGroupEditor?: (owner: object | null | undefined, groupId: string, session: number) => Promise<void>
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
  ) => Promise<{ ok: boolean; message: string }>
  prksOpenNewPersonModalFromPeoplePage?: (owner?: object) => void
  deletePerson?: (ctx?: unknown, generation?: number) => Promise<void>
  prksTogglePersonWorksEdit?: (ctx?: unknown) => void
  prksRemoveWorkRoleLink?: (button: HTMLButtonElement) => Promise<void>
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
  prksOpenFolderModalFromLibrarySearch?: (query?: string) => void
  prksOfflineRecentlyAddedFetch?: () => Promise<{
    source?: string
    value?: unknown
  } | null>
  prksResolveOfflineRecentlyAdded?: (offline: unknown) => unknown[] | null
  prksEffectiveProjectionRows?: (rows: unknown[], domain: string) => unknown[]
  prksOfflineDomainGeneration?: (domain: string) => unknown
  prksRefreshPendingWorkMetadata?: () => Promise<void>
  prksPendingWorkMetadataGeneration?: () => unknown
  prksHideWorkThumbPreview?: () => void
  prksReleaseWorkThumbPreview?: (root: ParentNode | null) => void
  prksReleaseLazyWorkThumbs?: (root: ParentNode | null) => void
  /** `returnFocus` names the opener when it no longer holds focus (a busy button). */
  openModal?: (id: string, options?: { returnFocus?: HTMLElement | null }) => void
  __prksFolderDashboardState?: {
    vueOwned?: boolean
    container?: HTMLElement | null
    recentlyAddedLoading?: boolean
    recentlyAddedWorks?: unknown[] | null
    switchTab?: (tab: string) => void | Promise<void>
    [key: string]: unknown
  }
  __prksFolderLibraryBrandHomeReset?: boolean
  prksSync?: { subscribe?: (listener: () => void) => () => void }
  prksCreateConceptFlow?: (
    initialName?: string,
    ownerOpts?: {
      tabId?: string
      generation?: number
      isCurrent?: (generation: number) => boolean
    },
  ) => Promise<unknown>
  prksResearchMarkdownHtml?: (text: string) => string
  prksEscapeHtml?: (value: unknown) => string
  prksPageHeaderIconHtml?: (name: string) => string
  prksIcon?: (
    name: string,
    options?: { size?: string | number; className?: string },
  ) => string
  prksPromptTextDialog?: (opts: PrksPromptTextOptions) => Promise<string | null>
  prksConfirmDestructive?: (opts: PrksConfirmDestructiveOptions) => Promise<boolean>
  prksAlertDialog?: (opts: PrksAlertOptions) => Promise<void>
  prksNavigate?: (hash: string, options?: PrksNavigateOptions) => void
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
      sources: Array<{ work_id: string; work_title: string; pages: string }>
    },
    session: import('./src/features/arguments/types').ArgumentEditSession,
  ) => Promise<{ id?: string } | null>
  prksDeleteArgumentDurably?: (argumentId: string) => Promise<unknown>
  prksArgumentSaveMessage?: (err: unknown, fallback: string) => string
  deleteArgument?: (id: string) => Promise<{ status?: string } | unknown>
  createArgument?: (body: {
    name: string
    kind?: string
    main_text?: string
    targets?: Array<{ type: string; id: string; verdict_id: string }>
    sources?: Array<{ work_id: string; pages?: string }>
  }) => Promise<{ id?: string } | null>
  fetchArguments?: () => Promise<Array<{ id?: string; name?: string; kind?: string }>>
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
  addWorkToPlaylist?: (playlistId: string, workId: string) => Promise<unknown>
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
    onPick: (id: string, pickType?: string) => void
  }) => void
  createPosition?: (body: { name: string; description?: string }) => Promise<{ id?: string } | null>
  updateConcept?: (
    id: string,
    body: { name?: string; description?: string },
    options?: {
      definitionEdit?: import('./src/features/concepts/types').ConceptDefinitionEdit
      identityEdit?: import('./src/features/concepts/types').ConceptAliasesEdit
    },
  ) => Promise<unknown>
  prksBeginConceptDefinitionEdit?: (
    conceptId: string,
  ) => Promise<import('./src/features/concepts/types').ConceptDefinitionEdit | null>
  prksBeginConceptAliasesEdit?: (
    conceptId: string,
  ) => Promise<import('./src/features/concepts/types').ConceptAliasesEdit | null>
  deleteConcept?: (id: string) => Promise<unknown>
  putConceptAliases?: (
    id: string,
    aliases: string[],
    options?: { aliasesEdit?: import('./src/features/concepts/types').ConceptAliasesEdit },
  ) => Promise<unknown>
  putConceptParents?: (id: string, parentIds: string[]) => Promise<unknown>
}
