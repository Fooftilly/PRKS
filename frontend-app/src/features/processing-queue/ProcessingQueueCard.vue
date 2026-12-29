<script setup lang="ts">
import { formatters, NO_TEXT, t, type LiveText } from '../../i18n'
import { fileSizeText } from '../../domain/labels'
import { parseServerInstant } from '../../domain/server-time'
import { computed, nextTick, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue'
import { readOnly } from '../library-role/role'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksPdfNotice from '../../components/PrksPdfNotice.vue'
import type { LookupField } from '../../api/metadata-lookup'
import { processingItemPdfUrl, type ProcessingItem, type ProcessingItemEdit } from '../../api/processing-items'
import ProcessingFolderPicker from './ProcessingFolderPicker.vue'
import MetadataLookup from '../work/MetadataLookup.vue'
import { repaintDraft, titleFromFilename, type ProcessingQueueOption, type QueueAction } from './queue'

const props = defineProps<{
  item: ProcessingItem
  folders: ProcessingQueueOption[]
  recentFolder?: string
  docTypes: ProcessingQueueOption[]
  /** Null where the queue beside the card has the checkbox of the file. */
  selected: boolean | null
  active?: boolean
  action?: QueueAction
  batchPending?: boolean
  error: string
}>()

// A save can accept further typing. Imports and removal may drop the card.
const locked = computed(() => props.action === 'import' || props.action === 'batch' || props.action === 'remove')
const busy = computed(() => !!props.action)

const emit = defineEmits<{
  save: [edit: ProcessingItemEdit, thenImport: boolean]
  import: []
  remove: []
  select: [on: boolean]
  dirty: [on: boolean]
  folderPicked: [id: string]
}>()

/** A viewer the page mounted: the PRKS PDF viewer in read-only preview mode. */
interface PdfPreview {
  destroy?: () => void
}

type MountPreview = (target: HTMLElement, src: string, title: string) => Promise<PdfPreview | null>

/** The check reads the whole PDF, so a file is checked when its card is first shown. */
const seen = ref(false)
watch(() => props.active, (active) => { if (active) seen.value = true }, { immediate: true })

const previewing = ref(false)
const previewHost = ref<HTMLElement | null>(null)
const previewError = shallowRef<LiveText>(NO_TEXT)
let preview: PdfPreview | null = null
let previewRun = 0

function closePreview(): void {
  previewRun += 1
  try {
    preview?.destroy?.()
  } catch {
    // The viewer's own teardown; nothing here depends on it.
  }
  preview = null
}

watch(() => props.active, (active) => {
  if (!active && previewing.value) {
    closePreview()
    previewing.value = false
    previewError.value = NO_TEXT
  }
})

async function togglePreview(): Promise<void> {
  if (previewing.value) {
    closePreview()
    previewing.value = false
    return
  }
  previewing.value = true
  previewError.value = NO_TEXT
  const run = ++previewRun
  await nextTick()
  if (run !== previewRun) return
  const mount = (globalThis as { prksMountPdfPreview?: MountPreview }).prksMountPdfPreview
  const host = previewHost.value
  if (typeof mount !== 'function' || !host) {
    previewError.value = () => t('processing.card.viewerMissing')
    return
  }
  try {
    const viewer = await mount(host, processingItemPdfUrl(props.item.id), props.item.original_filename)
    if (run !== previewRun) {
      viewer?.destroy?.()
      return
    }
    preview = viewer
  } catch {
    if (run === previewRun) previewError.value = () => t('processing.card.previewFailed')
  }
}

onBeforeUnmount(closePreview)

/** The last save's outcome, shown beside the draft. */
const saveStatus = ref<'' | 'saving' | 'saved'>('')
watch(busy, (busy, was) => {
  if (saveStatus.value === 'saving' && was && !busy) saveStatus.value = props.error ? '' : 'saved'
})
const domId = computed(() => `prks-pq-${props.item.id}`)

function fromItem(item: ProcessingItem): Required<ProcessingItemEdit> {
  const draft = item.draft
  return {
    title: draft?.title ?? '',
    author_text: draft?.author_text ?? '',
    year: draft?.year ?? '',
    doc_type: draft?.doc_type ?? '',
    doi: draft?.doi ?? '',
    isbn: draft?.isbn ?? '',
    target_folder_id: draft?.target_folder_id ?? '',
  }
}

const draft = reactive(fromItem(props.item))
const fileHeading = ref<HTMLElement | null>(null)
const searchInfo = computed(() => ({
  id: props.item.id, title: draft.title.trim(), author: draft.author_text.trim(), year: draft.year.trim(),
}))
defineExpose({ searchInfo, focusFile: () => fileHeading.value?.focus() })

/** The draft as it was when Save was pressed, until the next revision arrives. */
let submitted: Required<ProcessingItemEdit> | null = null
// A new revision (saved here, or refused with the item as it now is) repaints
// the draft, keeping any field edited while the save was in flight.
watch(() => props.item.revision, () => {
  Object.assign(draft, repaintDraft({ ...draft }, submitted, fromItem(props.item)))
  submitted = null
})

const dirty = computed(() => {
  const base = fromItem(props.item)
  return (Object.keys(base) as (keyof typeof base)[]).some((key) => base[key] !== draft[key])
})
// The queue imports the saved draft, so a batch import must know which cards have unsaved edits.
watch(dirty, (on) => emit('dirty', on), { immediate: true })
onBeforeUnmount(() => emit('dirty', false))

const fallbackTitle = computed(() => titleFromFilename(props.item.original_filename))
const titleHelp = computed(() =>
  draft.title.trim() ? undefined : t('processing.card.titleFallback', { title: fallbackTitle.value }))

const size = computed(() => {
  const bytes = props.item.byte_size
  if (bytes < 1024) return fileSizeText(bytes, 'B')
  if (bytes < 1024 * 1024) return fileSizeText(bytes / 1024, 'KB', { maximumFractionDigits: 0 })
  return fileSizeText(bytes / (1024 * 1024), 'MB', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
})

const uploaded = computed(() => formatters().date(parseServerInstant(props.item.created_at)) || props.item.created_at)

function chooseFolder(id: string): void {
  draft.target_folder_id = id
  if (id) emit('folderPicked', id)
}

const docTypeChoices = computed(() => {
  const value = draft.doc_type
  if (!value || props.docTypes.some((one) => one.value === value)) return props.docTypes
  return [...props.docTypes, { value, label: value }]
})

const quickTypes = computed(() => props.docTypes.filter((choice) =>
  ['article', 'book'].includes(choice.value),
))

const isQuickType = computed(() => quickTypes.value.some((choice) => choice.value === draft.doc_type))
const otherTypes = computed(() => docTypeChoices.value.filter((choice) =>
  !quickTypes.value.some((quick) => quick.value === choice.value),
))

/** A lookup fills only the fields this card shows; the Work editor takes the rest after import. */
const LOOKUP_ACCEPTS: readonly LookupField[] = ['title', 'author_text', 'year', 'doc_type', 'doi', 'isbn']

function applyLookup(values: Partial<Record<LookupField, string>>): void {
  for (const field of LOOKUP_ACCEPTS) {
    const value = values[field]
    if (value !== undefined) draft[field as keyof typeof draft] = value
  }
}

function save(thenImport = false): void {
  if (busy.value || readOnly.value) return
  saveStatus.value = 'saving'
  submitted = { ...draft }
  emit('save', { ...draft }, thenImport)
}

watch(draft, () => {
  if (saveStatus.value === 'saved') saveStatus.value = ''
})
</script>

<template>
  <article class="project-card prks-processing-card" :data-processing-item-id="item.id" :data-prks-draft-saved="dirty ? undefined : ''">
    <header class="prks-processing-card__header">
      <label v-if="selected !== null" class="prks-processing-card__select" data-prks-edit>
        <input
          type="checkbox"
          :checked="selected"
          :disabled="busy || batchPending"
          data-processing-select
          :aria-label="t('processing.card.select', { file: item.original_filename })"
          @change="emit('select', ($event.target as HTMLInputElement).checked)"
        >
      </label>
      <div ref="fileHeading" tabindex="-1" class="card-title prks-processing-card__title">{{ item.original_filename }}</div>
      <p class="meta-row prks-processing-card__meta">{{ t('processing.card.meta', { size, date: uploaded }) }}</p>
    </header>
    <form class="form-pane form-pane--tight prks-processing-card__core" @submit.prevent="save()">
      <PrksField v-slot="{ labelledBy, describedBy }" :label="t('common.field.title')" :for-id="`${domId}-title`" :help="titleHelp">
        <input :id="`${domId}-title`" v-model="draft.title" type="text" :disabled="locked" data-field="title" :placeholder="fallbackTitle" :aria-labelledby="labelledBy" :aria-describedby="describedBy">
      </PrksField>
      <PrksField v-slot="{ labelledBy, describedBy }" :label="t('processing.card.author')" :for-id="`${domId}-author`">
        <input :id="`${domId}-author`" v-model="draft.author_text" type="text" :disabled="locked" data-field="author_text" :aria-labelledby="labelledBy" :aria-describedby="describedBy">
      </PrksField>
      <PrksField v-slot="{ labelledBy, describedBy }" :label="t('work.meta.year')" :for-id="`${domId}-year`">
        <input :id="`${domId}-year`" v-model="draft.year" type="text" inputmode="numeric" :disabled="locked" data-field="year" :aria-labelledby="labelledBy" :aria-describedby="describedBy">
      </PrksField>
      <PrksField v-slot="{ labelledBy, describedBy }" :label="t('processing.card.type')" :for-id="`${domId}-type`">
        <div class="processing-types" role="group" :aria-labelledby="labelledBy">
          <PrksButton
            v-for="choice in quickTypes" :key="choice.value"
            :data-quick-type="choice.value"
            :aria-pressed="choice.value === draft.doc_type"
            :disabled="locked"
            variant="secondary"
            size="sm"
            @click="draft.doc_type = choice.value"
          >{{ choice.label }}</PrksButton>
          <select
            :id="`${domId}-type`" data-field="doc_type"
            :value="isQuickType ? '__more' : draft.doc_type"
            :disabled="locked" :aria-labelledby="labelledBy" :aria-describedby="describedBy"
            @change="draft.doc_type = ($event.target as HTMLSelectElement).value"
          >
            <option v-if="isQuickType" value="__more" disabled>{{ t('processing.card.moreTypes') }}</option>
            <option value="">{{ t('processing.card.notSet') }}</option>
            <option v-for="option in otherTypes" :key="option.value" :value="option.value">{{ option.label }}</option>
          </select>
        </div>
      </PrksField>
      <ProcessingFolderPicker
        :id="`${domId}-folder`" :folders="folders" :value="draft.target_folder_id"
        :recent="recentFolder" :disabled="locked" @choose="chooseFolder"
      />
      <PrksField v-slot="{ labelledBy, describedBy }" :label="t('work.meta.doi')" :for-id="`${domId}-doi`">
        <input :id="`${domId}-doi`" v-model="draft.doi" type="text" autocomplete="off" :disabled="locked" data-field="doi" :aria-labelledby="labelledBy" :aria-describedby="describedBy">
      </PrksField>
      <MetadataLookup kind="doi" :value="draft.doi" :current="draft" :accepts="LOOKUP_ACCEPTS" :disabled="locked" :id-prefix="domId" @apply="applyLookup" />
      <PrksField v-slot="{ labelledBy, describedBy }" :label="t('work.meta.isbn')" :for-id="`${domId}-isbn`">
        <input :id="`${domId}-isbn`" v-model="draft.isbn" type="text" autocomplete="off" :disabled="locked" data-field="isbn" :aria-labelledby="labelledBy" :aria-describedby="describedBy">
      </PrksField>
      <MetadataLookup kind="isbn" :value="draft.isbn" :current="draft" :accepts="LOOKUP_ACCEPTS" :disabled="locked" :id-prefix="domId" @apply="applyLookup" />
      <PrksPdfNotice :source="seen ? processingItemPdfUrl(item.id) : null" />
      <PrksInlineMessage v-if="error" tone="error" status data-processing-error>{{ error }}</PrksInlineMessage>
      <div class="prks-processing-card__actions">
        <PrksButton type="submit" data-prks-edit :icon="action === 'save' ? 'clock' : 'save'"
          :compact-label="action === 'save' ? t('processing.card.saving') : t('processing.card.saveDraft')"
          :disabled="!dirty || busy" :busy="action === 'save'" data-processing-save />
        <PrksButton data-prks-edit variant="primary" :disabled="busy"
          :busy="action === 'save-import' || action === 'import' || action === 'batch'"
          :busy-label="action === 'save-import' ? t('processing.card.saving') : t('processing.queue.importing')"
          data-processing-import @click="dirty ? save(true) : emit('import')">
          {{ dirty ? t('processing.saveAndImport') : t('common.action.import') }}
        </PrksButton>
        <PrksButton
          :icon="previewing ? 'eye-off' : 'eye'"
          :compact-label="previewing ? t('processing.card.hidePreview') : t('processing.card.preview')"
          :aria-expanded="previewing"
          data-processing-preview
          @click="togglePreview"
        />
        <PrksButton data-prks-edit variant="quiet-danger" :icon="action === 'remove' ? 'clock' : 'trash'"
          :compact-label="action === 'remove' ? t('common.status.deleting') : t('common.action.delete')"
          :disabled="busy" :busy="action === 'remove'" data-processing-remove @click="emit('remove')" />
      </div>
      <p class="meta-row" role="status" data-processing-save-status>
        <template v-if="action === 'remove'">{{ t('common.status.deleting') }}</template>
        <template v-else-if="saveStatus === 'saving'">{{ t('processing.card.saving') }}</template>
        <template v-else-if="dirty">{{ t('processing.card.unsaved') }}</template>
        <template v-else-if="saveStatus === 'saved'">{{ t('processing.card.saved') }}</template>
      </p>
    </form>
    <div
      v-if="previewing"
      ref="previewHost"
      class="prks-processing-card__preview"
      :aria-label="t('processing.card.previewOf', { file: item.original_filename })"
      data-processing-preview-host
    ></div>
    <PrksInlineMessage v-if="previewing && previewError()" tone="error" status data-processing-preview-error>{{ previewError() }}</PrksInlineMessage>
  </article>
</template>

<style scoped>
.prks-processing-card {
  container: review-card / inline-size;
  min-width: 0;
  padding: var(--space-md);
}
.prks-processing-card__core {
  width: 100%;
  max-width: none;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
}
.prks-processing-card__core > * {
  min-width: 0;
}
.prks-processing-card__core :deep(:is(input[type="text"], select)) {
  width: 100%;
  max-width: none;
}
@container review-card (min-width: 270px) {
  .prks-processing-card__core { grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); }
  .prks-processing-card__core > * { grid-column: 1 / -1; }
  .prks-processing-card__core > .prks-field:has([data-field="author_text"]) { grid-column: 1; }
  .prks-processing-card__core > .prks-field:has([data-field="year"]) { grid-column: 2; }
}

.prks-processing-card__core .processing-types select {
  flex: 1 1 6rem;
  min-width: 0;
  width: auto;
}
.processing-types {
  display: flex;
  gap: var(--space-xs);
  flex-wrap: wrap;
}
.processing-types .prks-btn {
  justify-content: flex-start;
  text-align: start;
  white-space: normal;
  overflow-wrap: anywhere;
  height: auto;
  min-width: 0;
}
@media (max-width: 900px), (any-pointer: coarse) {
  .prks-processing-card :is(.prks-btn, .result-item, select, input[type="search"]) { min-height: 44px; }
  .prks-processing-card__select {
    display: grid;
    place-items: center;
    min-width: 44px;
    min-height: 44px;
    margin: -12px;
  }

}

.prks-processing-card__header {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: var(--space-sm);
  flex-wrap: wrap;
}

.prks-processing-card__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-xs);
}
.prks-processing-card__actions :deep([data-processing-remove]) {
  margin-inline-start: auto;
}
@container review-card (max-width: 439px) {
  .prks-processing-card__actions :deep([data-processing-import]) {
    flex: 1 1 7rem;
    min-width: 0;
    white-space: normal;
    overflow-wrap: anywhere;
    height: auto;
  }
}

.prks-processing-card__preview {
  width: 100%;
  height: 32rem;
  position: relative;
  border: 1px solid var(--border);
  margin-top: 0.75rem;
}
</style>
