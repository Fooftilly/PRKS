<script setup lang="ts">
import { t } from '../../i18n'
import I18nText from '../../i18n/I18nText'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import type { ProcessingItem } from '../../api/processing-items'
import type { ProcessingQueue, ProcessingQueueOption } from './queue'
import type { MergeOpener } from '../work-merge/model'
import CitationImport from './CitationImport.vue'
import ProcessingQueueFinder from './ProcessingQueueFinder.vue'
import ProcessingQueueCard from './ProcessingQueueCard.vue'

const recentFolder = ref('')
const props = defineProps<{
  queue: ProcessingQueue
  folders: ProcessingQueueOption[]
  docTypes: ProcessingQueueOption[]
  /** The tab showing this page; a merge started here acts for it while it still does. */
  opener?: MergeOpener
}>()

const state = props.queue.state
const picker = ref<HTMLInputElement | null>(null)
const dragging = ref(false)
let dragDepth = 0

// Keep every card mounted when changing files so local edits and lookups survive.
const currentId = ref('')
const active = computed(() => state.items.find((item) => item.id === currentId.value) ?? state.items[0])

const queueList = ref<HTMLElement | null>(null)
const activeIndex = computed(() => state.items.indexOf(active.value))

const previousButton = ref<InstanceType<typeof PrksButton> | null>(null)
const nextButton = ref<InstanceType<typeof PrksButton> | null>(null)

const batchBar = ref<HTMLElement | null>(null)
const uploadButton = ref<InstanceType<typeof PrksButton> | null>(null)
const heading = ref<HTMLElement | null>(null)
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
    else heading.value?.focus()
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

// Only move the filenames, never the surrounding draft or page.
watch(() => active.value?.id, () => {
  const list = queueList.value
  const row = list?.querySelector<HTMLElement>('.is-current')
  if (!list || !row) return
  const bounds = list.getBoundingClientRect()
  const rect = row.getBoundingClientRect()
  if (rect.left < bounds.left || rect.right > bounds.left + list.clientWidth) {
    list.scrollLeft += rect.left - bounds.left
  }
  if (rect.top < bounds.top) list.scrollTop += rect.top - bounds.top
  else if (rect.bottom > bounds.top + list.clientHeight) list.scrollTop += rect.bottom - bounds.top - list.clientHeight
}, { flush: 'post' })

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
  else heading.value?.focus()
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
onBeforeUnmount(() => { mounted = false })

async function save(id: string, edit: Parameters<ProcessingQueue['save']>[1], thenImport: boolean): Promise<void> {
  const revision = await props.queue.save(id, edit, thenImport)
  if (revision === null || !thenImport) return
  // Let the card reconcile its revision first. importOne refuses newer, unsaved edits.
  await nextTick()
  if (mounted && state.items.some((item) => item.id === id)) await props.queue.importOne(id, revision)
}

async function confirmRemoval(item: ProcessingItem): Promise<void> {
  if (state.busy.has(item.id) || !window.prksConfirmDestructive) return
  const dirty = state.dirty.has(item.id)
  const confirmed = await window.prksConfirmDestructive({
    title: t('processing.queue.removeTitle', { file: item.original_filename }),
    message: dirty ? t('processing.queue.removeDirty') : t('processing.queue.removeMessage'),
    confirmLabel: t('processing.queue.removeConfirm'),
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
  if (files.length) void props.queue.upload(files)
}

/** The Work an upload was imported as, which a duplicate warning can merge away. */
function importedWork(itemId: string | null): string | null {
  return state.imported.find((done) => done.itemId === itemId)?.workId ?? null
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
  <div class="prks-processing-page" data-prks-processing-queue>
    <div
      class="prks-processing-drop"
      :class="{ 'prks-processing-drop--active': dragging }"
      data-processing-drop
      @dragenter="dragEnter"
      @dragover.prevent
      @dragleave="dragLeave"
      @drop="dropped"
    >
      <div class="prks-page-header page-header prks-processing-head">
        <h2 ref="heading" class="prks-page-title" tabindex="-1" data-processing-heading>{{ t('processing.queue.title') }}</h2>
        <div class="page-header__actions">
          <PrksButton icon="refresh-cw" :compact-label="t('common.action.refresh')" :busy="state.loading" :busy-label="t('common.status.loading')" data-processing-refresh @click="queue.load()" />
          <PrksButton ref="uploadButton" icon="upload" variant="primary" :compact-label="t('processing.queue.upload')" :busy="state.uploading > 0" :busy-label="t('common.status.uploading')" data-processing-upload @click="pick" />
        </div>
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
      </div>
      <p v-if="!state.items.length || dragging" class="meta-row">
        {{ t('processing.queue.drop') }}
      </p>
    </div>
    <CitationImport />
    <ul v-if="state.uploads.length" class="prks-processing-uploads" data-processing-uploads aria-live="polite">
      <li
        v-for="(note, index) in state.uploads"
        :key="index"
        :class="{ 'meta-row--error': note.state === 'failed' }"
        class="meta-row"
        :data-processing-upload-state="note.state"
      >
        <strong>{{ note.filename }}</strong>:
        <template v-if="note.state === 'sending'">
          {{ t('common.status.uploading') }}
          <progress
            max="100"
            :value="note.percent"
            :aria-label="t('processing.queue.uploadingFile', { file: note.filename })"
            data-processing-upload-progress
          >{{ note.percent }}%</progress>
          {{ note.percent }}%
        </template>
        <template v-else>{{ note.message() }}</template>
        <template v-if="note.duplicates">
          {{ t('processing.queue.sameFileAs') }}
          <template v-for="work in note.duplicates.works" :key="`w-${work.id}`">
            <a :href="`#/works/${encodeURIComponent(work.id)}`">{{ work.title || t('processing.queue.aWork') }}</a>{{ ' ' }}
            <PrksButton
              v-if="importedWork(note.itemId)"
              size="sm"
              :aria-label="t('processing.queue.mergeInto', { work: work.title || t('processing.queue.thisWork') })"
              :data-processing-merge-into="work.id"
              @click="mergeInto(importedWork(note.itemId)!, work, $event)"
            >{{ t('processing.queue.mergeIntoButton') }}</PrksButton>{{ ' ' }}
          </template>
          <template v-for="other in note.duplicates.items" :key="`i-${other.id}`">“{{ other.original_filename }}” </template>
          <template v-if="note.duplicates.more_items || note.duplicates.more_works">{{ t('processing.queue.andMore') }}</template>.
        </template>
      </li>
    </ul>
    <ul v-if="state.imported.length" class="prks-processing-imported" data-processing-imported aria-live="polite">
      <I18nText v-for="done in state.imported" :key="done.itemId" tag="li" class="meta-row" keypath="processing.queue.imported">
        <template #work><a :href="`#/works/${encodeURIComponent(done.workId)}`">{{ done.filename || t('processing.queue.theWork') }}</a></template>
      </I18nText>
    </ul>
    <PrksInlineMessage v-if="state.loadError()" tone="error" status data-processing-load-error>{{ state.loadError() }}</PrksInlineMessage>
    <ProcessingQueueFinder
      v-if="finder" :queue="queue" :drafts="drafts" :current="active?.id" :blocked="finder === 'unsaved'"
      @choose="showFile" @close="showFile()"
    />
    <div v-if="state.items.length" v-show="!finder" ref="batchBar" class="prks-processing-batch" tabindex="-1">
      <strong>{{ t('processing.queueLabel') }}<template v-if="state.items.length === 1"> · {{ state.items.length }}</template></strong>
      <label class="meta-row">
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
      <PrksButton v-if="selectedCount" variant="primary" :disabled="selectedUnsaved.length > 0 || selectedBusy"
        :busy="queue.batchPending" :busy-label="t('processing.queue.importing')" data-processing-import-selected @click="queue.importSelected()">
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
      <nav v-if="state.items.length > 1" ref="queueList" :aria-label="t('processing.queueLabel')" class="processing-review__queue">
        <div v-for="item in state.items" :key="item.id" class="processing-review__row"
          :class="{ 'is-current': item === active }">
          <label>
            <input type="checkbox" :checked="state.selected.has(item.id)" :disabled="queue.batchPending || state.busy.has(item.id)"
              :aria-label="t('processing.card.select', { file: item.original_filename })"
              @change="queue.toggle(item.id, ($event.target as HTMLInputElement).checked)">
          </label>
          <PrksButton variant="ghost" :aria-current="item === active ? 'true' : undefined" @click="currentId = item.id">
            <span>{{ item.original_filename }}</span>
            <small v-if="state.errors[item.id]">{{ state.errors[item.id]?.() }}</small>
            <small v-else-if="state.dirty.has(item.id)">{{ t('processing.card.unsaved') }}</small>
          </PrksButton>
        </div>
      </nav>
      <div class="list-view" data-processing-list>
        <p v-if="state.loaded && !state.items.length" class="meta-row" data-processing-empty>{{ t('processing.queue.empty') }}</p>
        <ProcessingQueueCard
          ref="cards"
          v-for="item in state.items"
          :key="item.id"
          v-show="item === active"
          :item="item"
          :folders="folders"
          :recent-folder="recentFolder"
          @folder-picked="recentFolder = $event"
          :doc-types="docTypes"
          :selected="state.selected.has(item.id)"
          :active="item === active"
          :action="state.busy.get(item.id)"
          :batch-pending="queue.batchPending"
          :error="state.errors[item.id]?.() ?? ''"
          @save="(edit, thenImport) => save(item.id, edit, thenImport)"
          @import="queue.importOne(item.id)"
          @remove="confirmRemoval(item)"
          @dirty="(on) => queue.setDirty(item.id, on)"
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
.prks-processing-head {
  margin: 0;
  padding: 0;
  border: 0;
}
.prks-processing-head .prks-page-title {
  flex: 1 1 11rem;
}
.prks-processing-head .page-header__actions {
  max-width: 100%;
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
  gap: var(--space-lg);
  container-type: inline-size;
}
.processing-review > .list-view {
  flex: 1;
  min-width: 0;
}
.processing-review__queue {
  flex: 0 0 27%;
  max-height: 65dvh;
  overflow: auto;
}
.processing-review__row {
  display: flex;
  align-items: center;
  padding-inline-end: var(--space-xs);
  border-bottom: 1px solid var(--border);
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

.processing-review__steps :deep(.prks-btn),
.processing-review__row label {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: var(--control-height-md);
  min-height: var(--control-height-md);
}
@media (max-width: 900px), (any-pointer: coarse) {
  .processing-review__steps :deep(.prks-btn),
  .processing-review__row label {
    min-width: 44px;
    min-height: 44px;
  }
}

.processing-review__row label { cursor: pointer; }
.processing-review__row input,
.prks-processing-batch input {
  margin: 0;
  width: 1rem;
  height: 1rem;
  accent-color: var(--accent);
}

.prks-processing-batch :deep(.prks-btn:focus-visible),
.processing-review__row :deep(.prks-btn:focus-visible) {
  outline-offset: -2px;
}

.processing-review__row.is-current {
  background: var(--surface-selected);
}
.processing-review__row :deep(.prks-btn) {
  flex: 1;
  min-width: 0;
  flex-direction: column;
  align-items: flex-start;
  white-space: normal;
  height: auto;
  overflow-wrap: anywhere;
  text-align: start;
}
@container (max-width: 720px) {
  .prks-processing-batch { column-gap: var(--space-xs); }
  .prks-processing-batch:has(.processing-review__steps) > strong {
    display: none;
  }
  .prks-processing-batch .processing-review__steps { margin-inline-start: auto; }
  .processing-review__queue {
    display: flex;
    flex: 1 0 100%;
    max-height: 8rem;
    scroll-snap-type: x proximity;
  }
  .processing-review__row { flex: 0 0 min(80%, 16rem); scroll-snap-align: start; }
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

.prks-processing-uploads,
.prks-processing-imported {
  list-style: none;
  padding: 0;
  max-height: 8rem;
  overflow: auto;
  overflow-wrap: anywhere;
}
</style>
