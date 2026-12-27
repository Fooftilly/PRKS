<script lang="ts">
// A split workspace can mount the library in more than one Vue root.
let librarySequence = 0
</script>

<script setup lang="ts">
import { t } from '../../i18n'
import { useDebounceFn } from '@vueuse/core'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import PrksWorkSort from '../../components/PrksWorkSort.vue'
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import FolderIcon from './FolderIcon.vue'
import FolderTree from './FolderTree.vue'
import RecentlyAddedPane from './RecentlyAddedPane.vue'
import {
  folderLibraryIntentsKey,
  claimInitialLibraryQuery,
  persistFolderFilter,
  persistRecentlyAddedFilter,
  readFolderLibraryTabFromStorage,
  readRecentlyAddedFilterFromStorage,
} from './intents'
import type { FolderLibraryProjection } from './projection'
import { buildFolderTree, normalizeGlanceParts, type GlancePart } from './tree'
import { refreshFolderIcons } from './tree-icons'
import type { FolderLibraryTab, RecentlyAddedWork } from './types'
import { initLazyWorkThumbs, releaseWorkThumbResources } from './work-thumb-lifecycle'

const props = defineProps<{
  projection: FolderLibraryProjection
  contentRoot?: HTMLElement | null
}>()

const intents = inject(folderLibraryIntentsKey)
const initialChrome = intents?.readTreeChrome?.() ?? { expandedIds: [], libraryQuery: null }

/**
 * A restored session query has to land on this pane's chrome. Otherwise the
 * one-time claim is spent on a local ref, and the next mount of the same pane
 * starts empty.
 */
function initialLibraryQuery(): string {
  if (initialChrome.libraryQuery != null) return initialChrome.libraryQuery
  const claimed = claimInitialLibraryQuery()
  if (claimed == null) return ''
  intents?.writeLibraryQuery?.(claimed)
  return claimed
}

const tabPrefix = `library-${++librarySequence}`
const activeTab = ref<FolderLibraryTab>(readFolderLibraryTabFromStorage())
const folderFilter = ref(initialLibraryQuery())
const expandedIds = ref(new Set(initialChrome.expandedIds))
const filesFilter = ref(readRecentlyAddedFilterFromStorage())
/** Debounced queries drive expensive tree / card paints (#233 useDebounceFn). */
const treeFilterQuery = ref(folderFilter.value)
const filesFilterQuery = ref(filesFilter.value)
const rootEl = ref<HTMLElement | null>(null)
const modeHost = ref<HTMLElement | null>(null)
const folderSearch = ref<HTMLInputElement | null>(null)
const folderSearchIcon = ref<HTMLElement | null>(null)
const filesSearch = ref<HTMLInputElement | null>(null)
const filesSearchIcon = ref<HTMLElement | null>(null)
const expandToggleBtn = ref<HTMLElement | null>(null)
const recentlyAddedPane = ref<InstanceType<typeof RecentlyAddedPane> | null>(null)
const glanceParts = ref<GlancePart[]>([])
/** Bumped when pending work-metadata overlay changes while Recently Added is mounted. */
const overlayRevision = ref(0)

const recentlyAddedWorks = ref<RecentlyAddedWork[] | null>(null)
const recentlyAddedCached = ref(false)
const recentlyAddedUnavailable = ref(false)
const recentlyAddedLoading = ref(false)
const recentlyAddedGeneration = ref<unknown>(null)
const recentlyAddedPendingGeneration = ref<unknown>(null)
/** Drop async completions after leave / remount / superseded loads. */
let surfaceAlive = true
let loadEpoch = 0
/** Invalidate in-flight debounced filter writes (VueUse has no .cancel here). */
let folderFilterEpoch = 0
let filesFilterEpoch = 0

const unavailable = computed(() => props.projection.availability === 'unavailable')
const folders = computed(() => props.projection.folders)

function surfaceStillOwned(): boolean {
  return surfaceAlive && !!rootEl.value?.isConnected
}

const treeView = computed(() => buildFolderTree(folders.value, treeFilterQuery.value, expandedIds.value))

const filteringFolders = computed(() => !!treeFilterQuery.value.trim())
const hasCollapsible = computed(() => !filteringFolders.value && treeView.value.hasCollapsible)

const expandAllCollapsed = computed(() => treeView.value.allCollapsed)

const expandToggleLabel = computed(() => (expandAllCollapsed.value ? t('common.expandAll') : t('common.collapseAll')))

const foldersActive = computed(() => activeTab.value !== 'recently-added')

const catalogParts = computed(() => {
  void props.projection.generation
  const fn = window.prksFolderLibraryCatalogGlanceParts
  return typeof fn === 'function' ? fn(folders.value) : []
})

let offlineDispose: (() => void) | null = null
let overlayDispose: (() => void) | null = null

/**
 * Publish a thin bridge for legacy helpers that still read dashboard chrome
 * (offline banner binding, glance extras). Mark vueOwned so the legacy
 * metadata-sync subscriber does not replace Vue-owned Recently Added DOM.
 * Multi-owner: register per contentRoot so Main/Secondary do not clobber each other.
 */
function syncLegacyDashboardState(): void {
  if (!surfaceStillOwned()) return
  const content = props.contentRoot
  if (!content) return
  const state = {
    folders: [...folders.value],
    container: content,
    activeTab: activeTab.value,
    filterQuery: treeFilterQuery.value,
    recentlyAddedFilterQuery: filesFilterQuery.value,
    // Rows stay on the bridge for glance extras ("N recently added").
    // vueOwned keeps legacy metadata-sync / DOM paint from owning the pane.
    recentlyAddedWorks: recentlyAddedWorks.value ? [...recentlyAddedWorks.value] : null,
    recentlyAddedGeneration: recentlyAddedGeneration.value,
    recentlyAddedPendingGeneration: recentlyAddedPendingGeneration.value,
    recentlyAddedCached: recentlyAddedCached.value,
    recentlyAddedLoading: recentlyAddedLoading.value,
    vueOwned: true,
    // Awaitable entry for `prksSwitchFolderLibraryTab` / E2E helpers.
    switchTab: (tab: string) =>
      setActiveTab(tab === 'recently-added' ? 'recently-added' : 'folders'),
  }
  if (typeof window.prksPublishFolderDashboardState === 'function') {
    window.prksPublishFolderDashboardState(state)
  } else {
    window.__prksFolderDashboardState = state
  }
}

function rememberExpanded(): void {
  intents?.writeExpanded?.([...expandedIds.value])
}

function rememberLibraryQuery(query: string): void {
  intents?.writeLibraryQuery?.(query)
  persistFolderFilter(query)
}

function scheduleOwnerGlance(): void {
  intents?.scheduleGlance(rootEl.value, {
    folders: folders.value,
    recentlyAddedWorks: recentlyAddedWorks.value,
    onParts: (parts) => {
      if (!surfaceStillOwned() || unavailable.value) return
      glanceParts.value = normalizeGlanceParts(parts)
    },
  })
}

function paintCatalogGlance(): void {
  if (unavailable.value) return
  glanceParts.value = normalizeGlanceParts(catalogParts.value)
}

const applyFolderFilter = useDebounceFn((query: string, epoch: number) => {
  if (epoch !== folderFilterEpoch || !surfaceStillOwned()) return
  treeFilterQuery.value = query
  rememberLibraryQuery(query)
  syncLegacyDashboardState()
}, 150)

const applyFilesFilter = useDebounceFn((query: string, epoch: number) => {
  if (epoch !== filesFilterEpoch || !surfaceStillOwned()) return
  filesFilterQuery.value = query
  persistRecentlyAddedFilter(query)
  syncLegacyDashboardState()
}, 150)

watch(hasCollapsible, () => {
  paintExpandIcon()
}, { flush: 'post' })

watch(folderFilter, (q) => {
  const epoch = ++folderFilterEpoch
  applyFolderFilter(q, epoch)
})

watch(filesFilter, (q) => {
  const epoch = ++filesFilterEpoch
  applyFilesFilter(q, epoch)
})

function releaseRecentlyAddedResources(): void {
  recentlyAddedPane.value?.releaseThumbs?.()
  const root = rootEl.value
  if (root) releaseWorkThumbResources(root.querySelector('#prks-folder-library-recently-added'))
}

/**
 * Switch tabs. Re-entering Recently Added always awaits load — same as legacy
 * `prksSwitchFolderLibraryTab`, which re-ran the fetch even when already on
 * that tab. A same-tab no-op left the loading placeholder as the only child
 * and made offline metadata E2E helpers race the first paint.
 */
async function setActiveTab(tab: FolderLibraryTab): Promise<void> {
  if (tab !== activeTab.value) {
    if (activeTab.value === 'recently-added') {
      releaseRecentlyAddedResources()
    }
    activeTab.value = tab
    intents?.switchTab(tab)
    syncLegacyDashboardState()
  }
  if (tab === 'recently-added') {
    await loadRecentlyAdded(false)
  }
}

async function loadRecentlyAdded(force: boolean): Promise<void> {
  if (!surfaceStillOwned()) return
  const epoch = ++loadEpoch
  const routeGen = props.projection.generation
  recentlyAddedLoading.value = true
  syncLegacyDashboardState()
  try {
    const result = await intents?.loadRecentlyAdded(force, {
      works: recentlyAddedWorks.value,
      generation: recentlyAddedGeneration.value,
      pendingGeneration: recentlyAddedPendingGeneration.value,
      offlineCached: recentlyAddedCached.value,
    })
    // Drop obsolete responses after overlapping loads / retain refresh.
    if (!surfaceStillOwned() || epoch !== loadEpoch || props.projection.generation !== routeGen) {
      return
    }
    if (!result) {
      recentlyAddedWorks.value = null
      recentlyAddedUnavailable.value = true
      recentlyAddedGeneration.value = null
      recentlyAddedPendingGeneration.value = null
      syncLegacyDashboardState()
      return
    }
    const prevPending = recentlyAddedPendingGeneration.value
    recentlyAddedWorks.value = result.works
    recentlyAddedCached.value = result.offlineCached
    recentlyAddedUnavailable.value = result.unavailable
    recentlyAddedGeneration.value = result.generation
    recentlyAddedPendingGeneration.value = result.pendingGeneration
    if (!result.reused || result.pendingGeneration !== prevPending) {
      overlayRevision.value += 1
    }
    syncLegacyDashboardState()
    // Flush child RecentlyAddedPane paint (flush:post) before callers resume.
    await nextTick()
    if (!surfaceStillOwned() || epoch !== loadEpoch) return
    // #170: always re-init after paint (including cached) so prune runs.
    if (activeTab.value === 'recently-added') {
      const pane = rootEl.value?.querySelector('#prks-folder-library-recently-added')
      initLazyWorkThumbs(pane)
    }
  } catch {
    if (!surfaceStillOwned() || epoch !== loadEpoch) return
    recentlyAddedWorks.value = null
    recentlyAddedUnavailable.value = true
    recentlyAddedGeneration.value = null
    recentlyAddedPendingGeneration.value = null
    syncLegacyDashboardState()
  } finally {
    if (epoch === loadEpoch) {
      recentlyAddedLoading.value = false
      if (surfaceStillOwned()) syncLegacyDashboardState()
    }
  }
}

function onToggleFolder(folderId: string): void {
  const next = new Set(expandedIds.value)
  if (next.has(folderId)) next.delete(folderId)
  else next.add(folderId)
  expandedIds.value = next
  rememberExpanded()
}

function onExpandAll(): void {
  expandedIds.value = treeView.value.allCollapsed ? new Set(treeView.value.collapsibleIds) : new Set()
  rememberExpanded()
}

function onTabKeydown(event: KeyboardEvent): void {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  let tab: FolderLibraryTab
  switch (event.key) {
    case 'Home': tab = 'folders'; break
    case 'End': tab = 'recently-added'; break
    case 'ArrowLeft':
    case 'ArrowRight': tab = foldersActive.value ? 'recently-added' : 'folders'; break
    default: return
  }
  event.preventDefault()
  event.stopPropagation()
  if (activeTab.value !== tab) void setActiveTab(tab)
  rootEl.value?.querySelector<HTMLButtonElement>(`[data-tab="${tab}"]`)?.focus()
}

function onCreateFolder(query: string, opener: HTMLElement): void {
  intents?.createFolder(query, opener)
}

function newFolder(event: MouseEvent): void {
  if (event.currentTarget instanceof HTMLElement) onCreateFolder('', event.currentTarget)
}

async function onFolderSearchKey(event: KeyboardEvent): Promise<void> {
  if (event.isComposing || event.defaultPrevented || !folderFilter.value) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    onFolderSearchClear()
    return
  }
  if (event.key !== 'Enter' || event.repeat || !folderFilter.value.trim()) return
  event.preventDefault()
  // A quick Enter can arrive before the debounced paint.
  const query = folderFilter.value
  if (query !== treeFilterQuery.value) {
    folderFilterEpoch += 1
    treeFilterQuery.value = query
    rememberLibraryQuery(query)
    syncLegacyDashboardState()
    await nextTick()
  }
  if (!surfaceStillOwned() || !foldersActive.value || folderFilter.value !== query) return
  rootEl.value?.querySelector<HTMLAnchorElement>('.prks-folder-tree__row--match .prks-folder-tree__link')?.focus()
}

function onFolderSearchClear(): void {
  folderSearch.value?.focus()
  folderFilterEpoch += 1
  folderFilter.value = ''
  treeFilterQuery.value = ''
  rememberLibraryQuery('')
  syncLegacyDashboardState()
}

function onFilesSearchClear(): void {
  filesSearch.value?.focus()
  filesFilterEpoch += 1
  filesFilter.value = ''
  filesFilterQuery.value = ''
  persistRecentlyAddedFilter('')
  syncLegacyDashboardState()
}

function paintSearchIcons(): void {
  const html =
    typeof window.prksTagSearchIconHtml === 'function' ? window.prksTagSearchIconHtml() : ''
  if (folderSearchIcon.value) folderSearchIcon.value.innerHTML = html
  if (filesSearchIcon.value) filesSearchIcon.value.innerHTML = html
}

function paintBrowseMode(): void {
  const host = modeHost.value
  if (!host) return
  host.innerHTML =
    window.prksWorkBrowseModeToggleHtml?.('prks-work-browse-mode-recently-added') ?? ''
  window.prksBindWorkBrowseMode?.(rootEl.value)
}

/**
 * Brand-home clears session storage then retain-refreshes with
 * `__prksFolderLibraryBrandHomeReset`. Adopt that intentional clear without
 * clobbering an in-progress typed filter on ordinary projection refreshes.
 */
function syncFiltersFromBrandHomeReset(): void {
  if (!window.__prksFolderLibraryBrandHomeReset) return
  window.__prksFolderLibraryBrandHomeReset = false
  folderFilterEpoch += 1
  folderFilter.value = ''
  treeFilterQuery.value = ''
  rememberLibraryQuery('')
}

function paintExpandIcon(): void {
  refreshFolderIcons(expandToggleBtn.value)
}

onMounted(() => {
  surfaceAlive = true
  syncLegacyDashboardState()
  paintCatalogGlance()
  paintSearchIcons()
  paintExpandIcon()
  scheduleOwnerGlance()
  offlineDispose = intents?.bindFolderOfflineState(props.contentRoot ?? null) ?? null
  overlayDispose =
    intents?.subscribeMetadataOverlay(() => {
      if (!surfaceStillOwned()) return
      overlayRevision.value += 1
      recentlyAddedPendingGeneration.value =
        typeof window.prksPendingWorkMetadataGeneration === 'function'
          ? window.prksPendingWorkMetadataGeneration()
          : recentlyAddedPendingGeneration.value
      syncLegacyDashboardState()
    }) ?? null
  paintBrowseMode()
  if (activeTab.value === 'recently-added') {
    void loadRecentlyAdded(false).catch(() => {})
  }
})

watch(
  () => props.projection.generation,
  async () => {
    // Brand-home may clear storage + legacy filter while the Vue surface is
    // retained — adopt that reset without wiping ordinary typed filters.
    syncFiltersFromBrandHomeReset()
    syncLegacyDashboardState()
    await nextTick()
    if (!surfaceStillOwned()) return
    paintCatalogGlance()
    paintSearchIcons()
    scheduleOwnerGlance()
    paintBrowseMode()
    if (activeTab.value === 'recently-added') {
      void loadRecentlyAdded(false).catch(() => {})
    }
  },
)

onBeforeUnmount(() => {
  surfaceAlive = false
  loadEpoch += 1
  folderFilterEpoch += 1
  filesFilterEpoch += 1
  releaseRecentlyAddedResources()
  releaseWorkThumbResources(rootEl.value)
  offlineDispose?.()
  offlineDispose = null
  overlayDispose?.()
  overlayDispose = null
  const content = props.contentRoot
  if (content && typeof window.prksUnpublishFolderDashboardState === 'function') {
    window.prksUnpublishFolderDashboardState(content)
  } else {
    const st = window.__prksFolderDashboardState
    if (
      st &&
      st.vueOwned &&
      st.container &&
      rootEl.value &&
      typeof (st.container as ParentNode).contains === 'function' &&
      (st.container as ParentNode).contains(rootEl.value)
    ) {
      window.__prksFolderDashboardState = undefined
    }
  }
})
</script>

<template>
  <div ref="rootEl" class="prks-folder-library" data-prks-folder-library-view>
    <template v-if="unavailable">
      <div class="prks-page-header page-header">
        <h2 class="prks-page-title">{{ t('folders.library.unavailable') }}</h2>
      </div>
      <PrksInlineMessage data-prks-role="offline-unavailable">
        {{ t('common.offline.listNotCached') }}
      </PrksInlineMessage>
    </template>
    <template v-else>
      <div class="prks-page-header page-header prks-folder-library__header">
        <h2 class="prks-page-title">{{ t('folders.library.title') }}</h2>
        <div data-prks-role="folder-library-glance-host">
          <p v-if="glanceParts.length" class="prks-page-summary" :aria-label="t('folders.library.glance')">
            <template v-for="(part, index) in glanceParts" :key="`${part.text}:${index}`">
              <span v-if="index > 0" class="prks-summary-sep" aria-hidden="true"> · </span>
              <a v-if="part.href" class="prks-summary-link" :href="part.href">{{ part.text }}</a>
              <template v-else>{{ part.text }}</template>
            </template>
          </p>
        </div>
      </div>
      <div class="tabs prks-folder-library__tabs" role="tablist" @keydown="onTabKeydown" :aria-label="t('folders.library.views')">
        <button
          type="button"
          class="tab-btn prks-tab prks-folder-library__tab-btn"
          :class="{ active: foldersActive, 'is-active': foldersActive }"
          role="tab"
          :id="`${tabPrefix}-folders`"
          data-tab="folders"
          :aria-controls="`${tabPrefix}-folders-pane`"
          :tabindex="foldersActive ? 0 : -1"
          :aria-selected="foldersActive ? 'true' : 'false'"
          @click="setActiveTab('folders')"
        >
          <FolderIcon name="folder" size="sm" />
          {{ t('folders.library.tabFolders') }}
        </button>
        <button
          type="button"
          class="tab-btn prks-tab prks-folder-library__tab-btn"
          :class="{ active: !foldersActive, 'is-active': !foldersActive }"
          role="tab"
          :id="`${tabPrefix}-recently-added`"
          data-tab="recently-added"
          :aria-controls="`${tabPrefix}-recently-added-pane`"
          :tabindex="!foldersActive ? 0 : -1"
          :aria-selected="!foldersActive ? 'true' : 'false'"
          @click="setActiveTab('recently-added')"
        >
          <FolderIcon name="clock" size="sm" />
          {{ t('folders.library.tabRecent') }}
        </button>
      </div>
      <div class="prks-folder-library__folders-toolbar" :class="{ 'is-hidden': !foldersActive }">
        <div class="tag-add-shell tag-add-shell--flush prks-folder-library__search">
          <div class="tag-add-shell__field">
            <span ref="folderSearchIcon" aria-hidden="true"></span>
            <input
              ref="folderSearch"
              id="prks-folder-library-search"
              data-prks-page-filter
              enterkeyhint="search"
              @keydown="onFolderSearchKey"
              v-model="folderFilter"
              type="text"
              class="tag-add-shell__input"
              :placeholder="t('folders.library.searchFolders')"
              maxlength="300"
              autocomplete="off"
              :aria-label="t('folders.library.filterFolders')"
            >
            <button
              v-show="folderFilter.trim()"
              type="button"
              class="tag-add-shell__clear"
              id="prks-folder-library-search-clear"
              :aria-label="t('common.clearSearch')"
              :title="t('common.clearSearch')"
              @click="onFolderSearchClear"
            >
              &times;
            </button>
          </div>
        </div>
        <PrksScopeLine :shown="treeView.matchCount" :filter="filteringFolders" />
        <div class="prks-folder-library__toolbar-actions">
          <PrksButton
            icon="folder-plus"
            :compact-label="t('folders.tree.new')"
            data-prks-role="folder-library-new-folder"
            @click="newFolder"
          />
          <button
            v-if="hasCollapsible"
            ref="expandToggleBtn"
            type="button"
            id="prks-folder-library-expand-toggle"
            class="prks-btn prks-btn--secondary prks-folder-library__toolbar-btn"
            :class="{ 'is-collapse-all': !expandAllCollapsed }"
            :aria-label="expandToggleLabel"
            :title="expandToggleLabel"
            @click="onExpandAll"
          >
            <span class="ribbon-btn__icon"><FolderIcon name="chevron-down" size="sm" /></span>
          </button>
        </div>
      </div>
      <div class="prks-folder-library__recently-added-toolbar" :class="{ 'is-hidden': foldersActive }">
        <div class="tag-add-shell tag-add-shell--flush prks-folder-library__search">
          <div class="tag-add-shell__field">
            <span ref="filesSearchIcon" aria-hidden="true"></span>
            <input
              ref="filesSearch"
              id="prks-folder-library-files-search"
              data-prks-page-filter
              v-model="filesFilter"
              type="text"
              class="tag-add-shell__input"
              :placeholder="t('folders.library.searchFiles')"
              maxlength="300"
              autocomplete="off"
              :aria-label="t('folders.library.filterFiles')"
            >
            <button
              v-show="filesFilter.trim()"
              type="button"
              class="tag-add-shell__clear"
              id="prks-folder-library-files-search-clear"
              :aria-label="t('common.clearSearch')"
              :title="t('common.clearSearch')"
              @click="onFilesSearchClear"
            >
              &times;
            </button>
          </div>
        </div>
        <PrksWorkSort list="added" :count="recentlyAddedWorks?.length ?? 0" />
        <div ref="modeHost" data-prks-folder-library-mode-host style="display: contents"></div>
      </div>
      <div class="prks-folder-library__body">
        <div
          class="prks-folder-library__pane"
          :class="{ 'is-hidden': !foldersActive }"
          :id="`${tabPrefix}-folders-pane`"
          data-pane="folders"
          :aria-labelledby="`${tabPrefix}-folders`"
          role="tabpanel"
          :aria-hidden="foldersActive ? 'false' : 'true'"
        >
          <div class="prks-folder-library__scroll" data-prks-folder-tree-host>
            <FolderTree
              :folders="folders"
              :filter-query="treeFilterQuery"
              :expanded-ids="expandedIds"
              @toggle="onToggleFolder"
              @create="onCreateFolder"
              @new-file="intents?.openWorkModal($event)"
              @clear="onFolderSearchClear"
            />
          </div>
        </div>
        <div
          class="prks-folder-library__pane prks-folder-library__pane--added"
          :class="{ 'is-hidden': foldersActive }"
          :id="`${tabPrefix}-recently-added-pane`"
          data-pane="recently-added"
          :aria-labelledby="`${tabPrefix}-recently-added`"
          role="tabpanel"
          :aria-hidden="foldersActive ? 'true' : 'false'"
        >
          <RecentlyAddedPane
            ref="recentlyAddedPane"
            @clear="onFilesSearchClear"
            @retry="!recentlyAddedLoading && loadRecentlyAdded(true)"
            :folders="folders"
            :filter-query="filesFilterQuery"
            :works="recentlyAddedWorks"
            :offline-cached="recentlyAddedCached"
            :unavailable="recentlyAddedUnavailable"
            :loading="recentlyAddedLoading"
            :generation="projection.generation"
            :overlay-revision="overlayRevision"
          />
        </div>
      </div>
    </template>
  </div>
</template>
