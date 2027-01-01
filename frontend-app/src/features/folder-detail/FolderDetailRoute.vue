<script setup lang="ts">
import { computed, inject, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import PrksPageState from '../../components/PrksPageState.vue'
import PinButton from '../pins/PinButton.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksWorkCard from '../../components/PrksWorkCard.vue'
import PrksWorkList from '../../components/PrksWorkList.vue'
import PrksWorkSort from '../../components/PrksWorkSort.vue'
import { useWorkSort } from '../../components/work-sort'
import { formatters, t } from '../../i18n'
import { openFolderLook } from '../looks/folder-look'
import { lookOf } from '../looks/looks'
import { useWorkCardCollection } from '../../components/use-work-card-collection'
import { workCardCollectionFingerprint, workCardId, workCardThumbOptions, workCardMatchesFilter, type PrksWorkCardWork } from '../../components/work-card'
import { openAnnotatedBibliography } from '../annotated-bibliography/opening'
import { nameFilterKey } from '../name-filter'
import FolderTree from '../folder-library/FolderTree.vue'
import { acceptFolderRows } from '../folder-library/projection'
import { folderDetailExpandIds, readFolderDetailTreeSnapshot } from '../folder-library/tree'
import type { FolderRow } from '../folder-library/types'
import FolderDetailNav from './FolderDetailNav.vue'
import FolderHeadingEditor from './FolderHeadingEditor.vue'
import FolderSubfolders from './FolderSubfolders.vue'
import { folderDetailIntentsKey } from './intents'
import type { FolderDetailProjection } from './projection'

const props = defineProps<{
  projection: FolderDetailProjection
}>()

const intents = inject(folderDetailIntentsKey)
const rootEl = ref<HTMLElement | null>(null)
const mainEl = ref<HTMLElement | null>(null)
const modeHost = ref<HTMLElement | null>(null)
const treeHost = ref<HTMLElement | null>(null)
const hierarchyRows = ref<FolderRow[]>([])
const hierarchyStatus = ref<'loading' | 'ready' | 'error'>('loading')
const expandedIds = ref(new Set(intents?.readExpanded?.() ?? []))

const ready = computed(() => props.projection.availability === 'ready' && !!props.projection.folder)
const unavailable = computed(() => props.projection.availability === 'unavailable')
const folder = computed(() => props.projection.folder)
const title = computed(() => folder.value?.title ?? '')
const description = computed(() => folder.value?.description || t('folders.detail.noDescription'))
const headerIcon = computed(() => window.prksPageHeaderIconHtml?.('folder', folder.value?.source) ?? '')
watch(() => folder.value?.source, (source) => {
  if (source) window.prksWorkspaceLookRecords?.('#/folders/', [{ id: String(source.id), ...lookOf(source) }])
}, { immediate: true })
watch(headerIcon, () => window.prksRefreshIcons?.(rootEl.value), { flush: 'post' })
const encodedId = computed(() => encodeURIComponent(String(folder.value?.id || '')))

const subfolderCount = (count: number): string => t('folders.tree.subfolders', { count })
const fileCount = (count: number): string => t('folders.tree.files', { count })

let mounted = true
function chooseLook(): void {
  const shown = folder.value
  const { generation } = props.projection
  if (!shown) return
  void openFolderLook(shown, () => mounted && props.projection.generation === generation && folder.value?.id === shown.id)
}

const editing = ref(false)
const editButton = ref<InstanceType<typeof PrksButton> | null>(null)
watch(() => folder.value?.id, () => { editing.value = false })
async function closeEditor(): Promise<void> {
  editing.value = false
  await nextTick()
  editButton.value?.focus()
}

const deleteBlockedReason = computed(() => {
  const current = folder.value
  if (!current) return ''
  const subfolders = current.children.length
  const files = current.works.length
  if (subfolders && files) {
    return t('folders.detail.deleteBlocked.both', { subfolders: subfolderCount(subfolders), files: fileCount(files) })
  }
  if (subfolders) return t('folders.detail.deleteBlocked.subfolders', { subfolders: subfolderCount(subfolders) })
  if (files) return t('folders.detail.deleteBlocked.files', { files: fileCount(files) })
  return ''
})

const summaryParts = computed(() => {
  const current = folder.value
  if (!current) return []
  return [subfolderCount(current.children.length), fileCount(current.works.length)]
})

const parentRef = computed(() => {
  const parent = folder.value?.source?.parent
  if (!parent || typeof parent !== 'object') return null
  const record = parent as { id?: unknown; title?: unknown }
  const id = record.id == null ? '' : String(record.id)
  const titleText = record.title == null ? '' : String(record.title)
  if (!id || !titleText) return null
  return { id, title: titleText }
})

const navKey = computed(() => {
  const current = folder.value
  if (!current) return ''
  const parent = parentRef.value
  return `${current.id}\u0000${current.title}\u0000${parent?.id || ''}\u0000${parent?.title || ''}`
})

const tabId = computed(() => {
  const id = intents?.owner()?.tabId
  return id == null ? '' : String(id)
})
// One Folder can be open in two panes: the id names the pane too.

const collectionClass = computed(() => {
  void props.projection.generation
  const fn = window.prksWorkBrowseCollectionClass
  return typeof fn === 'function' ? fn() : 'card-grid'
})

const searchIcon = computed(() => window.prksTagSearchIconHtml?.() ?? '')
const fileSearch = ref<HTMLInputElement | null>(null)
const fileQuery = ref('')
function clearFileSearch(): void {
  fileQuery.value = ''
  fileSearch.value?.focus()
}
watch(() => folder.value?.id, () => { fileQuery.value = '' })
const works = computed(() => props.projection.effectiveWorks as readonly PrksWorkCardWork[])
const sorted = useWorkSort('folder', works)
const matching = computed(() => {
  const needle = nameFilterKey(fileQuery.value)
  if (!needle) return null
  return new Set(works.value.filter((work) => workCardMatchesFilter(work, needle)))
})

function paintMode(): void {
  const host = modeHost.value
  if (!host) return
  host.innerHTML = window.prksWorkBrowseModeToggleHtml?.('prks-work-browse-mode-folder-files') ?? ''
  window.prksBindWorkBrowseMode?.(rootEl.value)
}

useWorkCardCollection(mainEl, {
  initWhen: () => !props.projection.offlineCached,
  source: () =>
    workCardCollectionFingerprint(works.value, {
      suppressThumbnail: props.projection.offlineCached,
    }),
})

function rememberExpanded(): void {
  intents?.writeExpanded?.([...expandedIds.value])
}

function mergeExpanded(ids: readonly string[]): void {
  if (!ids.length) return
  const next = new Set(expandedIds.value)
  let changed = false
  for (const id of ids) {
    if (!next.has(id)) {
      next.add(id)
      changed = true
    }
  }
  if (!changed) return
  expandedIds.value = next
  rememberExpanded()
}

function applyTreeSnapshot(value: unknown): void {
  if (!treeApplyAlive) return
  const snapshot = readFolderDetailTreeSnapshot(value)
  if (!snapshot) return
  if (snapshot.status === 'error') {
    hierarchyStatus.value = 'error'
    return
  }
  const rows = acceptFolderRows(snapshot.rows)
  if (!snapshot.selectionOnly) hierarchyRows.value = rows
  hierarchyStatus.value = 'ready'
  const selected = snapshot.selectedId || folder.value?.id || ''
  const displayed = snapshot.selectionOnly ? hierarchyRows.value : rows
  mergeExpanded(folderDetailExpandIds(selected, displayed))
}

type FolderTreeHost = HTMLElement & { __prksApplyFolderDetailTree?: (value: unknown) => void }

let boundTreeHost: FolderTreeHost | null = null
let treeApplyAlive = true

function clearTreeApply(host: FolderTreeHost | null): void {
  if (!host) return
  delete host.__prksApplyFolderDetailTree
  if (boundTreeHost === host) boundTreeHost = null
}

function bindTreeApply(): void {
  const host = treeHost.value as FolderTreeHost | null
  if (boundTreeHost && boundTreeHost !== host) clearTreeApply(boundTreeHost)
  if (!host) return
  host.__prksApplyFolderDetailTree = applyTreeSnapshot
  boundTreeHost = host
}

function rebindHierarchyNav(): void {
  const root = rootEl.value
  const current = folder.value
  if (!root || !current || !ready.value) return
  window.prksMountFolderHierarchyNav?.(intents?.owner() ?? null, current.source, root)
}

function commitSurface(): void {
  const root = rootEl.value
  const current = folder.value
  if (!root || !current || !ready.value) return
  bindTreeApply()
  window.prksCommitFolderDetailSurface?.(intents?.owner() ?? null, current.source, root, {
    preserveFolderWorkspace: props.projection.preserveWorkspace,
  })
}

function retryTree(): void {
  const load = window.prksFillFolderDetailTree
  if (!rootEl.value || !folder.value || !load || hierarchyStatus.value !== 'error') return
  // The Retry button unmounts while loading; keep keyboard focus in the tree pane.
  if (treeHost.value?.contains(document.activeElement)) treeHost.value.focus()
  hierarchyStatus.value = 'loading'
  // The catalogue keeps a failed read until a forced one.
  void load(intents?.owner() ?? null, folder.value.source, rootEl.value, { force: true })
}

function onDelete(): void {
  const id = folder.value?.id
  if (!id) return
  if (deleteBlockedReason.value) {
    void window.prksAlertMessage?.(deleteBlockedReason.value, t('folders.detail.delete'))
    return
  }
  void intents?.remove(id)
}

function onNewFolder(event: MouseEvent): void {
  const source = folder.value?.source
  if (source && event.currentTarget instanceof HTMLElement) intents?.createChild(source, event.currentTarget)
}

function onToggleFolder(folderId: string): void {
  const next = new Set(expandedIds.value)
  if (next.has(folderId)) next.delete(folderId)
  else next.add(folderId)
  expandedIds.value = next
  rememberExpanded()
}

let openRowShown = ''
/** Puts the row of the open folder in the middle of the list, once for each folder, unless it is in view. */
function showOpenRow(): void {
  const host = treeHost.value
  const id = folder.value?.id ?? ''
  // A narrow pane hides the list until it gets wider.
  if (!host?.clientHeight || openRowShown === id) return
  const row = host.querySelector('[aria-current="page"]')
  if (!row) return
  openRowShown = id
  const list = host.getBoundingClientRect()
  const at = row.getBoundingClientRect()
  if (at.top >= list.top && at.bottom <= list.bottom) return
  host.scrollTop += at.top - list.top - (list.height - at.height) / 2
}
watch(() => [hierarchyStatus.value, folder.value?.id, hierarchyRows.value], showOpenRow, { flush: 'post' })

let treeSize: ResizeObserver | null = null
watch(treeHost, (host) => {
  treeSize?.disconnect()
  if (!host || !('ResizeObserver' in window)) return
  treeSize = new ResizeObserver(showOpenRow)
  treeSize.observe(host)
}, { flush: 'post' })

onMounted(() => {
  paintMode()
  commitSurface()
})

onUnmounted(() => {
  mounted = false
  treeSize?.disconnect()
  treeApplyAlive = false
  clearTreeApply(boundTreeHost)
})

watch(
  () => ({
    key: `${props.projection.generation}:${folder.value?.id || ''}:${props.projection.preserveWorkspace ? '1' : '0'}:${props.projection.availability}`,
    nav: navKey.value,
  }),
  (current, previous) => {
    paintMode()
    if (current.key !== previous.key) {
      commitSurface()
      return
    }
    if (current.nav !== previous.nav) rebindHierarchyNav()
  },
  { flush: 'post' },
)
</script>

<template>
  <PrksPageState v-if="unavailable" kind="unsaved" :reason="t('folders.detail.unavailable')" />
  <PrksPageState v-else-if="!ready" kind="missing" :reason="t('folders.detail.notFound')" record="folder" />
  <div
    v-else
    ref="rootEl"
    class="prks-folder-detail"
    data-prks-role="folder-detail"
    data-prks-folder-detail-view
    data-prks-folder-layout="wide"
  >
    <aside class="prks-folder-detail__tree-pane" data-prks-role="folder-detail-tree" :aria-label="t('folders.tree.hierarchy')">
      <div class="prks-folder-detail__tree-head">
        <a class="prks-folder-detail__tree-all" href="#/folders">{{ t('folders.detail.allFolders') }}</a>
      </div>
      <div
        ref="treeHost"
        tabindex="-1"
        class="prks-folder-detail__tree-scroll"
        data-prks-folder-tree-host
        data-prks-folder-detail-tree-host
      >
        <PrksInlineMessage v-if="hierarchyStatus === 'loading'" status class="prks-folder-tree__empty folder-tree-feedback">
          {{ t('folders.detail.loading') }}
        </PrksInlineMessage>
        <div v-else-if="hierarchyStatus === 'error'" class="folder-tree-feedback">
          <PrksInlineMessage tone="error">{{ t('folders.detail.loadFailed') }}</PrksInlineMessage>
          <PrksButton icon="rotate-ccw" @click="retryTree">{{ t('common.action.retry') }}</PrksButton>
        </div>
        <FolderTree
          v-else
          variant="detail"
          :folders="hierarchyRows"
          :expanded-ids="expandedIds"
          :selected-id="folder?.id || null"
          @toggle="onToggleFolder"
        />
      </div>
    </aside>
    <div ref="mainEl" class="prks-folder-detail__main">
      <div class="prks-page-header page-header page-header--split prks-folder-detail__header">
        <FolderHeadingEditor
          v-if="editing && folder"
          :key="folder.id"
          :folder="folder"
          :generation="projection.generation"
          :tab-id="tabId"
          @done="closeEditor"
        />
        <div v-else class="page-header__title-row">
          <div class="prks-pin-title">
            <h1 class="prks-page-title">
              <span style="display: contents" v-html="headerIcon"></span>
              {{ title }}
            </h1>
            <PinButton v-if="folder" type="folder" :id="folder.id" :title="title" :record="folder.source" />
          </div>
          <PrksButton
            ref="editButton"
            size="sm"
            icon="pencil"
            :compact-label="t('folders.edit.open')"
            data-prks-edit
            data-prks-role="folder-detail-edit"
            @click="editing = true"
          />
          <PrksButton
            v-if="folder"
            size="sm"
            icon="palette"
            :compact-label="t('looks.title')"
            data-prks-edit
            data-prks-role="folder-look"
            @click="chooseLook"
          />
          <PrksButton size="sm" icon="folder-plus" data-prks-role="folder-detail-new-folder" @click="onNewFolder">
            {{ t('folders.detail.newSubfolder') }}
          </PrksButton>
          <PrksButton
            v-if="folder && works.length"
            size="sm"
            icon="quote"
            :compact-label="t('citations.annotated.title')"
            data-prks-role="folder-annotated-bibliography"
            @click="openAnnotatedBibliography({ title, parts: [{ workIds: sorted.map((work) => workCardId(work)) }] })"
          />
          <PrksButton
            v-if="folder"
            size="sm"
            icon="trash"
            :compact-label="t('folders.detail.delete')"
            variant="quiet-danger"
            class="prks-page-action--destructive"
            data-prks-edit
            :data-delete-folder-id="encodedId"
            @click="onDelete"
          />
        </div>
        <p v-if="summaryParts.length" class="prks-page-summary">
          <template v-for="(part, index) in summaryParts" :key="part">
            <span v-if="index > 0" class="prks-summary-sep" aria-hidden="true"> · </span>
            {{ part }}
          </template>
        </p>
        <p v-if="!editing" class="prks-folder-detail__description">{{ description }}</p>
      </div>
      <FolderDetailNav
        v-if="folder"
        :folder-id="folder.id"
        :title="title"
        :parent-id="parentRef?.id"
        :parent-title="parentRef?.title"
        :tab-id="tabId"
      />
      <FolderSubfolders :children="folder?.children || []" />
      <div class="prks-page-header page-header prks-folder-detail__files-header">
        <h2>{{ t('folders.detail.files') }}</h2>
        <span class="meta-row" role="status" aria-atomic="true">
          {{ matching ? t('folders.detail.matches', { shown: matching.size, total: works.length }) : formatters().number(works.length) }}
        </span>
        <div v-show="works.length" class="prks-folder-detail__file-actions">
          <div data-prks-work-selection-host></div>
          <PrksWorkSort list="folder" :count="works.length" />
          <div ref="modeHost" data-prks-folder-detail-mode-host style="display: contents"></div>
        </div>
        <div v-if="works.length" class="tag-add-shell tag-add-shell--flush prks-folder-detail__search">
          <div class="tag-add-shell__field">
            <span aria-hidden="true" v-html="searchIcon"></span>
            <input ref="fileSearch" v-model="fileQuery" type="search" maxlength="300" autocomplete="off"
              class="tag-add-shell__input folder-file-search" :aria-label="t('folders.library.searchFiles')"
              :placeholder="t('folders.library.searchFiles')">
            <button v-if="fileQuery" type="button" class="tag-add-shell__clear"
              :aria-label="t('common.clearSearch')" :title="t('common.clearSearch')" @click="clearFileSearch">
              &times;
            </button>
          </div>
        </div>
      </div>
      <PrksInlineMessage v-if="!works.length">{{ t('folders.detail.empty') }}</PrksInlineMessage>
      <div v-else-if="matching?.size === 0" class="folder-query-empty">
        <PrksInlineMessage status>{{ t('folders.recent.noMatch') }}</PrksInlineMessage>
        <PrksButton icon="x" data-prks-role="folder-clear-query" @click="clearFileSearch">
          {{ t('common.clearSearch') }}
        </PrksButton>
      </div>
      <div :class="collectionClass">
        <PrksWorkList v-slot="{ row: work }" :rows="sorted" :matching="matching" :scope="`${folder?.id} ${fileQuery}`" :row-key="workCardId" :suppress-thumbs="projection.offlineCached">
          <PrksWorkCard :work="work" :options="workCardThumbOptions(projection.offlineCached)" />
        </PrksWorkList>
      </div>
    </div>
  </div>
</template>

<style scoped>
.folder-tree-feedback {
  min-height: 5rem;
}
.folder-query-empty, .folder-tree-feedback {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-sm);
  padding-block: var(--space-md);
}
</style>
