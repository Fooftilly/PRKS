<script setup lang="ts">
import { t } from '../../i18n'
import { readOnly } from '../library-role/role'
import ProcessingActivity from './ProcessingActivity.vue'
import { useResizeObserver } from '@vueuse/core'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksListHeader from '../../components/PrksListHeader.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import { PROCESSING_LINK } from '../../app-shell/catalog'
import PrksState from '../../components/PrksState.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksPictureState from '../../components/PrksPictureState.vue'
import { useLibraryEmpty } from '../../components/use-library-empty'
import type { ProcessingItem } from '../../api/processing-items'
import type { ProcessingQueue, ProcessingQueueOption } from './queue'
import type { MergeOpener } from '../work-merge/model'
import CitationImport from './CitationImport.vue'
import ProcessingQueueFinder from './ProcessingQueueFinder.vue'
import ProcessingQueueCard from './ProcessingQueueCard.vue'
import ProcessingQueueList from './ProcessingQueueList.vue'

const recentFolder = ref('')
const props = defineProps<{
  queue: ProcessingQueue
  folders: ProcessingQueueOption[]
  docTypes: ProcessingQueueOption[]
  /** The tab showing this page; a merge started here acts for it while it still does. */
  opener?: MergeOpener
}>()

const state = props.queue.state

/** With the folders that an import here made. */
const newFolders = ref<ProcessingQueueOption[]>([])
const allFolders = computed(() => newFolders.value.length
  ? [...props.folders, ...newFolders.value].sort((a, b) => window.prksCompareNames(a.label, b.label))
  : props.folders)

function filed(folder: { id: string; title: string }): void {
  if (!allFolders.value.some(row => row.value === folder.id)) {
    newFolders.value = [...newFolders.value, { value: folder.id, label: folder.title }]
  }
  recentFolder.value = folder.id
}
const picker = ref<HTMLInputElement | null>(null)
const dragging = ref(false)
let dragDepth = 0

// Keep every card mounted when changing files so local edits and lookups survive.
const currentId = ref('')
const active = computed(() => state.items.find((item) => item.id === currentId.value) ?? state.items[0])

const list = ref<InstanceType<typeof ProcessingQueueList> | null>(null)
// One file needs no list. A queue that falls to one keeps it, so that the form does not move under the person.
const listed = ref(false)
watch(() => [state.items.length, state.departures.length] as const, ([items, departures]) => {
  if (items > 1 || departures) listed.value = true
  else if (!items) listed.value = false
}, { immediate: true })

/** What a narrow page shows of the open file. The choice holds from file to file. */
const view = ref<'details' | 'pdf'>('details')
function look(id: string): void {
  currentId.value = id
  view.value = 'pdf'
}

const page = ref<HTMLElement | null>(null)
const width = ref(0)
useResizeObserver(page, ([entry]) => { if (entry) width.value = entry.contentRect.width })
/** Room for the queue, a readable form and a readable PDF. */
const beside = computed(() => width.value >= (listed.value ? 860 : 640))
const activeIndex = computed(() => state.items.indexOf(active.value))

const previousButton = ref<InstanceType<typeof PrksButton> | null>(null)
const nextButton = ref<InstanceType<typeof PrksButton> | null>(null)

const batchBar = ref<HTMLElement | null>(null)
const uploadButton = ref<InstanceType<typeof PrksButton> | null>(null)
const heading = ref<InstanceType<typeof PrksListHeader> | null>(null)
const canStep = computed(() => ({ previous: activeIndex.value > 0, next: activeIndex.value < state.items.length - 1 }))

function step(direction: -1 | 1): void {
  const next = state.items[activeIndex.value + direction]
  if (next) currentId.value = next.id
}

// A step button that disables while focused drops focus to the page, whether a
// step or an import moved the boundary. Note the focused step before the patch;
// decide after it, because an import passes through a transient selection.
watch(canStep, (now) => {
  const focused = document.activeElement
  const on = (name: string) => focused instanceof Element && !!focused.closest(`[data-processing-${name}]`)
  const held = on('previous') && !now.previous ? 'previous' : on('next') && !now.next ? 'next' : null
  if (!held) return
  void nextTick(() => {
    const final = canStep.value
    const own = held === 'previous' ? previousButton : nextButton
    const partner = held === 'previous' ? nextButton : previousButton
    if (final[held] && own.value) own.value.focus()
    else if (final[held === 'previous' ? 'next' : 'previous'] && partner.value) partner.value.focus()
    else if (batchBar.value) batchBar.value.focus()
    // A pending upload disables Upload, and a disabled button drops focus.
    else if (!state.uploading && uploadButton.value) uploadButton.value.focus()
    else heading.value?.focusTitle()
  })
}, { flush: 'pre' })

// Keep the next review in the same slot after an import or removal.
watch(() => state.items.map(item => item.id), (ids, previous) => {
  const index = previous.indexOf(currentId.value)
  if (index < 0 || ids.includes(currentId.value)) return
  const left = new Set(ids)
  const after = previous.slice(index + 1).find(id => left.has(id))
  currentId.value = after ?? previous.slice(0, index).reverse().find(id => left.has(id)) ?? ''
})

/** Edits a role change stopped stay on the page, to copy. */
const keptEdits = ref(false)
watch(readOnly, (on) => { keptEdits.value = on && state.dirty.size > 0 }, { flush: 'sync' })

const selectedCount = computed(() => state.items.filter((one) => state.selected.has(one.id)).length)
const selectedUnsaved = computed(() => state.items.filter((one) => state.selected.has(one.id) && state.dirty.has(one.id)))
const cards = ref<InstanceType<typeof ProcessingQueueCard>[]>([])
const drafts = computed(() => new Map(cards.value.map(card => [card.searchInfo.id, card.searchInfo])))
const finder = ref<'all' | 'unsaved' | null>(null)
let returnTo: HTMLElement | null = null

function findFile(event: MouseEvent, mode: 'all' | 'unsaved'): void {
  if (mode === 'unsaved' && selectedUnsaved.value.length === 1) {
    void showFile(selectedUnsaved.value[0]!.id)
    return
  }
  returnTo = event.currentTarget as HTMLElement
  finder.value = mode
}

async function showFile(id?: string): Promise<void> {
  if (id) currentId.value = id
  finder.value = null
  await nextTick()
  if (!mounted) return
  const card = cards.value.find(one => one.searchInfo.id === id)
  if (card) card.focusFile()
  else if (returnTo?.isConnected) returnTo.focus()
  else if (batchBar.value) batchBar.value.focus()
  else heading.value?.focusTitle()
  returnTo = null
}

watch(() => state.items.length, count => {
  if (!count && finder.value) void showFile()
})

const selectedBusy = computed(() => state.items.some((one) => state.selected.has(one.id) && state.busy.has(one.id)))
// Select all operates on the same rows as the individual checkboxes.
const selectable = computed(() => state.items.filter((item) => !state.busy.has(item.id)))
const allSelected = computed(() => selectable.value.length
  ? selectable.value.every((item) => state.selected.has(item.id))
  : selectedCount.value > 0 && selectedCount.value === state.items.length)

let mounted = true
onBeforeUnmount(() => {
  mounted = false
  props.queue.close()
})

const activity = ref<InstanceType<typeof ProcessingActivity> | null>(null)

const emptyQueue = computed(() => state.loaded && !state.items.length)
const libraryEmpty = useLibraryEmpty(() => emptyQueue.value && !state.imported.length, () => state.items)
const allDone = computed(() => emptyQueue.value && !state.loadError() && !state.uploading && !activity.value?.attention &&
  (state.imported.length > 0 || libraryEmpty.value !== null))

/** The next file opens for review. An emptied queue gives the focus to the new Work's link. The person may have gone on. */
async function followImport(run: () => Promise<void>): Promise<void> {
  const before = state.imported.length
  await run()
  await nextTick()
  if (!mounted || state.imported.length === before) return
  const focused = document.activeElement
  if (focused && focused !== document.body && !focused.closest('[data-processing-import-selected]')) return
  const next = cards.value.find(card => card.searchInfo.id === active.value?.id)
  if (next) next.focusReview()
  else if (!list.value?.focusImported()) activity.value?.focusImported()
}

async function save(id: string, edit: Parameters<ProcessingQueue['save']>[1], thenImport: boolean): Promise<void> {
  const revision = await props.queue.save(id, edit, thenImport)
  if (revision === null || !thenImport) return
  // Let the card reconcile its revision first. importOne refuses newer, unsaved edits.
  await nextTick()
  if (mounted && state.items.some((item) => item.id === id)) await followImport(() => props.queue.importOne(id, revision))
}

async function confirmRemoval(item: ProcessingItem): Promise<void> {
  if (state.busy.has(item.id) || !window.prksConfirmDestructive) return
  const dirty = state.dirty.has(item.id)
  const confirmed = await window.prksConfirmDestructive({
    title: t('processing.queue.deleteTitle', { file: item.original_filename }),
    message: dirty ? t('processing.queue.deleteDirty') : t('processing.queue.deleteMessage'),
    confirmLabel: t('processing.queue.deleteConfirm'),
  })
  // Navigation or another edit during the dialog changes what the person reviewed.
  // A refresh of the same file does not.
  if (!confirmed || !mounted || active.value?.id !== item.id || state.dirty.has(item.id) !== dirty) return
  await props.queue.remove(item.id)
}

function pick(): void {
  picker.value?.click()
}

function picked(event: Event): void {
  const input = event.target as HTMLInputElement
  const files = input.files ? Array.from(input.files) : []
  input.value = ''
  if (files.length) void props.queue.upload(files)
}

function dragEnter(event: DragEvent): void {
  if (!event.dataTransfer?.types.includes('Files')) return
  event.preventDefault()
  dragDepth += 1
  dragging.value = true
}

function dragLeave(): void {
  dragDepth = Math.max(0, dragDepth - 1)
  if (!dragDepth) dragging.value = false
}

function dropped(event: DragEvent): void {
  event.preventDefault()
  dragDepth = 0
  dragging.value = false
  const files = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : []
  if (files.length && !readOnly.value) void props.queue.upload(files)
}

function mergeInto(sourceId: string, target: { id: string, title: string }, event: MouseEvent): void {
  window.prksOpenWorkMerge?.({ id: sourceId }, {
    target,
    returnFocus: event.currentTarget instanceof HTMLElement ? event.currentTarget : null,
    ...(props.opener ? { opener: props.opener } : {}),
  })
}

function selectAll(on: boolean): void {
  for (const item of selectable.value) props.queue.toggle(item.id, on)
}

onMounted(() => {
  void props.queue.load()
})
</script>

<template>
  <div v-if="readOnly && !keptEdits" class="prks-processing-page" data-prks-processing-queue>
    <PrksListHeader :link="PROCESSING_LINK" />
    <PrksState kind="empty" data-prks-role="processing-read-only" :heading="t('libraryRole.reader')" :message="t('libraryRole.noImport')" />
  </div>
  <div v-else ref="page" class="prks-processing-page" :class="{ 'prks-processing-page--beside': beside && active && !finder }" data-prks-processing-queue>
    <div
      class="prks-processing-drop"
      :class="{ 'prks-processing-drop--active': dragging }"
      data-processing-drop
      @dragenter="dragEnter"
      @dragover.prevent
      @dragleave="dragLeave"
      @drop="dropped"
    >
      <PrksListHeader ref="heading" class="prks-processing-head" :link="PROCESSING_LINK">
        <template v-if="state.items.length" #count><PrksScopeLine :total="state.items.length" /></template>
        <template #actions>
          <PrksButton icon="refresh-cw" :compact-label="t('common.action.refresh')" :busy="state.loading" :busy-label="t('common.status.loading')" data-processing-refresh @click="queue.load()" />
          <PrksButton ref="uploadButton" data-prks-edit icon="upload" variant="primary" :compact-label="t('processing.queue.upload')" :busy="state.uploading > 0" :busy-label="t('common.status.uploading')" data-processing-upload @click="pick" />
        </template>
      </PrksListHeader>
      <input
        ref="picker"
        class="hidden"
        type="file"
        accept="application/pdf,.pdf"
        multiple
        data-processing-picker
        :aria-label="t('processing.queue.pickerLabel')"
        @change="picked"
      >
      <p v-if="!state.items.length || dragging" class="meta-row" data-prks-edit>
        {{ t('processing.queue.drop') }}
      </p>
    </div>
    <CitationImport data-prks-edit :folders="allFolders" :recent-folder="recentFolder" @filed="filed" />
    <ProcessingActivity ref="activity" v-show="!finder" :state="state" @choose="showFile" @merge="mergeInto" />
    <PrksInlineMessage v-if="state.loadError()" tone="error" status data-processing-load-error>{{ state.loadError() }}</PrksInlineMessage>
    <ProcessingQueueFinder
      v-if="finder" :queue="queue" :drafts="drafts" :current="active?.id" :blocked="finder === 'unsaved'"
      @choose="showFile" @close="showFile()"
    />
    <div v-if="state.items.length" v-show="!finder" ref="batchBar" class="prks-processing-batch" tabindex="-1">
      <strong>{{ t('processing.queueLabel') }}<template v-if="state.items.length === 1"> · {{ state.items.length }}</template></strong>
      <label v-if="state.items.length > 1" class="meta-row" data-prks-edit>
        <input type="checkbox" :checked="allSelected" :indeterminate="selectedCount > 0 && !allSelected" :disabled="queue.batchPending || !selectable.length" data-processing-select-all @change="selectAll(($event.target as HTMLInputElement).checked)">
        {{ t('processing.queue.selectAll') }}
      </label>
      <div v-if="state.items.length > 1" class="processing-review__steps">
        <PrksButton
          variant="ghost" size="sm" icon="search" :compact-label="t('processing.queue.find')"
          data-processing-find @click="findFile($event, 'all')"
        />
        <PrksButton
          ref="previousButton"
          variant="ghost" size="sm" icon="chevron-left"
          :compact-label="t('processing.queue.previous')"
          :disabled="!canStep.previous" data-processing-previous @click="step(-1)"
        />
        <span class="meta-row" aria-live="polite" aria-atomic="true" data-processing-position>
          {{ t('processing.queue.position', { current: activeIndex + 1, total: state.items.length }) }}
        </span>
        <PrksButton
          ref="nextButton"
          variant="ghost" size="sm" icon="chevron-right"
          :compact-label="t('processing.queue.next')"
          :disabled="!canStep.next" data-processing-next @click="step(1)"
        />
      </div>
      <PrksButton v-if="selectedCount" data-prks-edit variant="primary" :disabled="selectedUnsaved.length > 0 || selectedBusy"
        :busy="queue.batchPending" :busy-label="t('processing.queue.importing')" data-processing-import-selected @click="followImport(() => queue.importSelected())">
        {{ t('processing.queue.importSelected', { count: selectedCount }) }}
      </PrksButton>
      <PrksButton
        v-if="selectedUnsaved.length" icon="pencil" :title="t('processing.queue.unsavedSelected')"
        :aria-description="t('processing.queue.unsavedSelected')" data-processing-batch-unsaved @click="findFile($event, 'unsaved')"
      >
        {{ t('processing.queue.review', { count: selectedUnsaved.length }) }}
      </PrksButton>
    </div>
    <div v-show="!finder" class="processing-review">
      <ProcessingQueueList
        v-if="listed" ref="list" class="processing-review__queue" :state="state" :current="active?.id" :titles="drafts"
        :batch-pending="queue.batchPending"
        @choose="currentId = $event" @look="look" @toggle="(id, on) => queue.toggle(id, on)" @forget="queue.forget($event)"
      />
      <div class="list-view" data-processing-list>
        <PrksPictureState
          v-if="allDone"
          picture="tray"
          :heading="t(libraryEmpty ? 'processing.queue.nothingYet' : 'processing.queue.allDone')"
          :message="t(libraryEmpty ? 'processing.queue.nothingText' : 'processing.queue.doneText')"
          data-processing-empty
        />
        <p v-else-if="emptyQueue && !state.loadError()" class="meta-row" data-processing-empty>{{ t('processing.queue.empty') }}</p>
        <ProcessingQueueCard
          ref="cards"
          v-for="item in state.items"
          :key="item.id"
          v-show="item === active"
          :item="item"
          :folders="allFolders"
          :recent-folder="recentFolder"
          @folder-picked="recentFolder = $event"
          :doc-types="docTypes"
          :selected="listed ? null : state.selected.has(item.id)"
          :beside="beside"
          :tab="view"
          @update:tab="view = $event"
          :active="item === active"
          :action="state.busy.get(item.id)"
          :batch-pending="queue.batchPending"
          :error="state.errors[item.id]?.() ?? ''"
          @save="(edit, thenImport) => save(item.id, edit, thenImport)"
          @import="followImport(() => queue.importOne(item.id))"
          @remove="confirmRemoval(item)"
          @dirty="(on) => queue.setDirty(item.id, on)"
          @alike="(works) => queue.setAlike(item.id, works)"
          @select="(on) => queue.toggle(item.id, on)"
        />
        <div v-if="state.nextCursor" class="prks-processing-load-more-row">
          <PrksButton variant="secondary" :busy="state.loading" :busy-label="t('common.status.loading')" data-processing-more @click="queue.load(true)">{{ t('common.action.loadMore') }}</PrksButton>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.prks-processing-page { container: processing / inline-size; }
.prks-processing-head :deep(.prks-directory-header) {
  margin: 0;
  padding: 0;
  border: 0;
}
.prks-processing-head :deep(.prks-btn__icon:not(:has(svg))) {
  display: none;
}
@container processing (min-width: 440px) {
  .prks-processing-head :deep([data-processing-upload]:has(svg)) {
    width: auto;
    padding-inline: var(--space-md);
  }
  .prks-processing-head :deep([data-processing-upload]:has(svg) .prks-btn__label) {
    position: static;
    width: auto;
    height: auto;
    clip-path: none;
  }
}

.processing-review {
  display: flex;
  align-items: flex-start;
  flex-wrap: wrap;
  gap: var(--space-md);
  container-type: inline-size;
}
/* The page is as high as the window: the queue, the form and the PDF scroll, and the actions stay. */
.prks-processing-page--beside {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  overflow: auto;
}
.prks-processing-page--beside > * { flex: none; }
.prks-processing-page--beside > .processing-review {
  flex: 1 0 26rem;
  flex-wrap: nowrap;
  align-items: stretch;
  min-height: 0;
  overflow: hidden;
}
.prks-processing-page--beside .processing-review__queue {
  flex: 0 0 clamp(12rem, 22%, 18rem);
  max-height: none;
}
.prks-processing-page--beside .processing-review > .list-view { min-height: 0; }
.processing-review > .list-view {
  flex: 1;
  min-width: 0;
}
.processing-review__queue {
  flex: 0 0 27%;
  max-height: 65dvh;
}
.processing-review__steps {
  display: inline-flex;
  align-items: center;
  font-variant-numeric: tabular-nums;
}

.processing-review__steps .meta-row {
  margin: 0;
  white-space: nowrap;
}

.processing-review__steps :deep(.prks-btn) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: var(--control-height-md);
  min-height: var(--control-height-md);
}
@media (max-width: 900px), (any-pointer: coarse) {
  .processing-review__steps :deep(.prks-btn) {
    min-width: 44px;
    min-height: 44px;
  }
}

.prks-processing-batch input {
  margin: 0;
  width: 1rem;
  height: 1rem;
  accent-color: var(--accent);
}

.prks-processing-batch :deep(.prks-btn:focus-visible) {
  outline-offset: -2px;
}
@container (max-width: 720px) {
  .prks-processing-batch { column-gap: var(--space-xs); }
  .prks-processing-batch:has(.processing-review__steps) > strong {
    display: none;
  }
  .prks-processing-batch .processing-review__steps { margin-inline-start: auto; }
  .processing-review__queue {
    flex: 1 0 100%;
    /* Two rows and a part of the next, so that a longer queue shows that it scrolls. */
    max-height: 10rem;
    border-top: 1px solid var(--border);
  }
  .processing-review > .list-view { flex-basis: 100%; }
}

.prks-processing-drop {
  padding-block: var(--space-sm);
  margin-bottom: var(--space-sm);
  border-bottom: 1px solid var(--border);
}
.prks-processing-drop p { margin: var(--space-sm) 0 0; }
.prks-processing-drop--active {
  outline: 1px dashed var(--accent-strong);
  outline-offset: -1px;
  background: var(--surface-selected);
}
.prks-processing-batch label {
  display: inline-flex;
  align-items: center;
  gap: var(--space-xs);
  min-height: var(--control-height-md);
  cursor: pointer;
}
@media (max-width: 900px), (any-pointer: coarse) {
  .prks-processing-batch label { min-height: 44px; }
}

.prks-processing-batch {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-xs) var(--space-md);
  margin-block: var(--space-sm);
  border-top: 1px solid var(--border);
  padding-top: var(--space-sm);
}
</style>
