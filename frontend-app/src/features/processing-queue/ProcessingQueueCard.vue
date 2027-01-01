<script setup lang="ts">
import { joinFacts } from '../../i18n/bidi'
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
import { processingItemPdfUrl, processingItemSoundUrl, processingItemThumbnailUrl, type ProcessingItem, type ProcessingItemEdit } from '../../api/processing-items'
import AlikeNotice from '../alike/AlikeNotice.vue'
import { useAlikeCheck } from '../alike/check'
import type { AlikeWork } from '../../api/works-alike'
import ProcessingFolderPicker from './ProcessingFolderPicker.vue'
import MetadataLookup from '../work/MetadataLookup.vue'
import { pictureFormatName } from '../pictures/formats'
import { formatName } from '../sound/formats'
import { textFormat } from '../text-file/formats'
import TextPreview from '../text-file/TextPreview.vue'
import { videoFormatName } from '../video-file/formats'
import { soundIsThere } from '../../api/recordings'
import { previewPlays } from '../sound/player'
import { repaintDraft, titleFromFilename, type ProcessingQueueOption, type QueueAction } from './queue'

const props = defineProps<{
  item: ProcessingItem
  folders: ProcessingQueueOption[]
  recentFolder?: string
  docTypes: ProcessingQueueOption[]
  /** Null where the queue beside the card has the checkbox of the file. */
  selected: boolean | null
  active?: boolean
  /** There is room for the PDF beside the form. Without it the two are tabs. */
  beside?: boolean
  tab?: 'details' | 'pdf'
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
  alike: [works: readonly AlikeWork[]]
  'update:tab': [tab: 'details' | 'pdf']
}>()

type PdfPreview = NonNullable<Awaited<ReturnType<NonNullable<typeof window.prksMountPdfPreview>>>>

/** The check reads the whole PDF, so a file is checked when its card is first shown. */
const seen = ref(false)
watch(() => props.active, (active) => { if (active) seen.value = true }, { immediate: true })

const previewHost = ref<HTMLElement | null>(null)
const previewError = shallowRef<LiveText>(NO_TEXT)
let preview: PdfPreview | null = null
let previewRun = 0

/** The PDF of the open file stands beside its form, or behind its own tab. */
const previewing = computed(() => !!props.active && (props.beside || props.tab === 'pdf'))

function closePreview(): void {
  previewRun += 1
  try {
    preview?.destroy?.()
  } catch {
    // The viewer's own teardown; nothing here depends on it.
  }
  preview = null
}

async function openPreview(): Promise<void> {
  previewError.value = NO_TEXT
  const run = ++previewRun
  await nextTick()
  if (run !== previewRun) return
  const mount = window.prksMountPdfPreview
  const host = previewHost.value
  if (typeof mount !== 'function' || !host) {
    previewError.value = () => t('processing.card.viewerMissing')
    return
  }
  try {
    const viewer = await mount(host, processingItemPdfUrl(props.item.id), props.item.original_filename, {
      selectionUses: [
        { label: t('processing.card.useAsTitle'), take: (text) => take('title', text) },
        { label: t('processing.card.useAsAuthor'), take: (text) => take('author_text', text) },
      ],
    })
    if (run !== previewRun) {
      viewer?.destroy?.()
      return
    }
    preview = viewer
  } catch {
    if (run === previewRun) previewError.value = () => t('processing.card.previewFailed')
  }
}

/** Why the browser does not play the sound or the video. `sound`: it shows no picture. */
const mediaProblem = ref<'offline' | 'unplayable' | 'sound' | null>(null)
const media = ref<HTMLMediaElement | null>(null)
let place = 0
async function mediaFailed(): Promise<void> {
  const url = processingItemSoundUrl(props.item.id)
  place = media.value?.currentTime ?? 0
  mediaProblem.value = await soundIsThere(url) ? 'unplayable' : 'offline'
}
function mediaKnown(): void {
  mediaProblem.value = media.value instanceof HTMLVideoElement && !media.value.videoWidth ? 'sound' : null
  if (place && media.value) media.value.currentTime = place
  place = 0
}
function mediaAgain(): void {
  mediaProblem.value = null
  media.value?.load()
}

watch(previewing, (on) => {
  mediaProblem.value = null
  place = 0
  if (on && !props.item.media_format) void openPreview()
  else closePreview()
}, { immediate: true })
onBeforeUnmount(closePreview)

/** What the last use of the marked text filled, told where the form is not in view. */
const taken = shallowRef<LiveText>(NO_TEXT)
function take(field: 'title' | 'author_text', text: string): void {
  if (locked.value || readOnly.value) return
  draft[field] = text
  taken.value = field === 'title'
    ? () => t('processing.card.titleTaken', { text })
    : () => t('processing.card.authorTaken', { text })
}
watch(() => [props.active, props.tab], () => { taken.value = NO_TEXT })
// Behind its tab the PDF is as high as the window: bring all of it into view.
watch(() => props.tab, (tab) => {
  if (tab === 'pdf' && props.active && !props.beside) void nextTick(() => tabRow.value?.scrollIntoView?.({ block: 'start' }))
})

const TABS = ['details', 'pdf'] as const
const tabRow = ref<HTMLElement | null>(null)
function onTabKey(event: KeyboardEvent): void {
  const next = event.key === 'Home' ? 'details' : event.key === 'End' ? 'pdf'
    : event.key === 'ArrowLeft' || event.key === 'ArrowRight' ? (props.tab === 'pdf' ? 'details' : 'pdf') : null
  if (!next) return
  event.preventDefault()
  emit('update:tab', next)
  tabRow.value?.querySelector<HTMLElement>(`[data-processing-tab="${next}"]`)?.focus()
}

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
defineExpose({
  searchInfo,
  focusFile: () => fileHeading.value?.focus(),
  /** The Title, or the tab that hides it. */
  focusReview: () => (!props.beside && props.tab === 'pdf' ? tabRow.value?.querySelector<HTMLElement>('[aria-selected="true"]')
    : document.getElementById(`${domId.value}-title`))?.focus(),
})

/** The draft as it was when Save was pressed, until the next revision arrives. */
let submitted: Required<ProcessingItemEdit> | null = null
// A new revision (saved here, or refused with the item as it now is) repaints
// the draft, keeping any field edited while the save was in flight.
watch(() => props.item.revision, () => {
  Object.assign(draft, repaintDraft({ ...draft }, submitted, fromItem(props.item)))
  submitted = null
})

/** The fields a person typed in: what the server reads later never fills them. */
const typed = new Set<string>()
// The server has read the PDF: what it wrote into the empty draft shows in the fields nobody touched.
watch(() => props.item.pdf, () => {
  const incoming = fromItem(props.item)
  for (const key of ['title', 'author_text', 'year', 'doi', 'isbn'] as const) {
    if (!draft[key] && !typed.has(key)) draft[key] = incoming[key]
  }
})

function onType(event: Event): void {
  const field = event.target instanceof HTMLElement ? event.target.dataset.field : ''
  if (field) typed.add(field)
}

/** A value stands as the PDF gave it, and nobody has saved the draft yet. */
function fromPdf(field: 'title' | 'author_text' | 'year' | 'doi' | 'isbn'): string | undefined {
  const pdf = props.item.pdf
  return pdf && props.item.revision === 0 && draft[field] && draft[field] === pdf[field]
    ? t(isBook.value ? 'common.fromBook' : 'common.fromPdf') : undefined
}

const dirty = computed(() => {
  const base = fromItem(props.item)
  return (Object.keys(base) as (keyof typeof base)[]).some((key) => base[key] !== draft[key])
})
// The queue imports the saved draft, so a batch import must know which cards have unsaved edits.
watch(dirty, (on) => emit('dirty', on), { immediate: true })
onBeforeUnmount(() => emit('dirty', false))

// Only the open file: a queue holds many cards.
const alike = useAlikeCheck()
watch(() => [props.active && !readOnly.value, { ...draft }] as const, ([open, now]) => {
  if (open) {
    alike.look({
      title: now.title.trim(), author: now.author_text.split(';')[0]!.trim(), year: now.year.trim(), doi: now.doi.trim(),
      isbn: now.isbn.trim(), doc_type: now.doc_type, processing_item_id: props.item.id,
    })
  }
}, { immediate: true })
watch(alike.works, works => emit('alike', works))
const sameFile = computed(() => alike.works.value.filter(work => work.match === 'file'))
const sameRecord = computed(() => alike.works.value.filter(work => work.match !== 'file'))

const fallbackTitle = computed(() => titleFromFilename(props.item.original_filename))
const titleHelp = computed(() =>
  draft.title.trim() ? fromPdf('title') : t('processing.card.titleFallback', { title: fallbackTitle.value }))

const size = computed(() => {
  const bytes = props.item.byte_size
  if (bytes < 1024) return fileSizeText(bytes, 'B')
  if (bytes < 1024 * 1024) return fileSizeText(bytes / 1024, 'KB', { maximumFractionDigits: 0 })
  return fileSizeText(bytes / (1024 * 1024), 'MB', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
})

const isBook = computed(() => props.item.media_format === 'epub')
const bookProblem = computed(() => {
  const state = props.item.pdf?.state
  if (!isBook.value) return ''
  if (state === 'protected') return t('createForms.source.bookProtected')
  if (state === 'unreadable') return t('createForms.source.bookDamaged')
  return noCover.value ? t('processing.card.noCover') : ''
})
/** The book has no cover, or the server has not read it yet. */
const noCover = ref(false)
watch(() => props.item.pdf, () => { noCover.value = false })
const pictureName = computed(() => pictureFormatName(props.item.media_format ?? ''))

const videoName = computed(() => videoFormatName(props.item.media_format ?? ''))

const textName = computed(() => {
  const format = textFormat(props.item.media_format)
  return format && (format === 'md' ? 'Markdown' : t('addSource.kind.text'))
})

const facts = computed(() => {
  const pages = props.item.pdf?.page_count
  return joinFacts([
    size.value,
    isBook.value ? 'EPUB' : props.item.media_format ? pictureName.value ?? videoName.value ?? textName.value ?? formatName(props.item.media_format) : '',
    pages ? t('processing.card.pages', { count: pages }) : '',
    t('processing.card.uploaded', { date: uploaded.value }),
  ])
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
  <article class="project-card prks-processing-card" :class="{ 'prks-processing-card--beside': beside }" :data-processing-item-id="item.id" :data-prks-draft-saved="dirty ? undefined : ''">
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
      <p class="meta-row prks-processing-card__meta">{{ facts }}</p>
    </header>
    <div v-if="!beside" ref="tabRow" class="prks-tabs prks-processing-card__tabs" role="tablist" :aria-label="item.original_filename" @keydown="onTabKey">
      <button
        v-for="name in TABS" :id="`${domId}-tab-${name}`" :key="name"
        type="button" class="prks-tab" role="tab" :data-processing-tab="name"
        :aria-selected="tab === name ? 'true' : 'false'" :aria-controls="`${domId}-${name}`"
        :tabindex="tab === name ? 0 : -1" @click="emit('update:tab', name)"
      >{{ name === 'details' ? t('processing.card.detailsTab') : isBook ? t('processing.card.coverTab') : pictureName ? t('processing.card.pictureTab') : videoName ? t('processing.card.videoTab') : textName ? t('processing.card.textTab') : item.media_format ? t('processing.card.soundTab') : t('processing.card.pdfTab') }}</button>
    </div>
    <div class="prks-processing-card__body">
      <form
        v-show="beside || tab !== 'pdf'" :id="`${domId}-details`" class="form-pane form-pane--tight prks-processing-card__core"
        :role="beside ? undefined : 'tabpanel'" :aria-labelledby="beside ? undefined : `${domId}-tab-details`"
        @submit.prevent="save()" @input="onType"
      >
        <div class="prks-processing-card__fields">
          <AlikeNotice :works="sameFile" />
          <PrksField v-slot="{ labelledBy, describedBy }" :label="t('common.field.title')" :for-id="`${domId}-title`" :help="titleHelp">
            <input :id="`${domId}-title`" v-model="draft.title" type="text" :disabled="locked" data-field="title" :placeholder="fallbackTitle" :aria-labelledby="labelledBy" :aria-describedby="describedBy">
          </PrksField>
          <AlikeNotice :works="sameRecord" />
          <PrksField v-slot="{ labelledBy, describedBy }" :label="t('processing.card.author')" :help="fromPdf('author_text')" :for-id="`${domId}-author`">
            <input :id="`${domId}-author`" v-model="draft.author_text" type="text" :disabled="locked" data-field="author_text" :aria-labelledby="labelledBy" :aria-describedby="describedBy">
          </PrksField>
          <PrksField v-slot="{ labelledBy, describedBy }" :label="t('work.meta.year')" :help="fromPdf('year')" :for-id="`${domId}-year`">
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
          <PrksField v-slot="{ labelledBy, describedBy }" :label="t('work.meta.doi')" :help="fromPdf('doi')" :for-id="`${domId}-doi`">
            <input :id="`${domId}-doi`" v-model="draft.doi" type="text" autocomplete="off" :disabled="locked" data-field="doi" :aria-labelledby="labelledBy" :aria-describedby="describedBy">
          </PrksField>
          <MetadataLookup kind="doi" :value="draft.doi" :current="draft" :accepts="LOOKUP_ACCEPTS" :disabled="locked" :id-prefix="domId" @apply="applyLookup" />
          <PrksField v-slot="{ labelledBy, describedBy }" :label="t('work.meta.isbn')" :help="fromPdf('isbn')" :for-id="`${domId}-isbn`">
            <input :id="`${domId}-isbn`" v-model="draft.isbn" type="text" autocomplete="off" :disabled="locked" data-field="isbn" :aria-labelledby="labelledBy" :aria-describedby="describedBy">
          </PrksField>
          <MetadataLookup kind="isbn" :value="draft.isbn" :current="draft" :accepts="LOOKUP_ACCEPTS" :disabled="locked" :id-prefix="domId" @apply="applyLookup" />
        </div>
      </form>
      <div class="prks-processing-card__foot">
        <PrksPdfNotice :source="seen && !item.media_format ? processingItemPdfUrl(item.id) : null" />
        <PrksInlineMessage v-if="error" tone="error" status data-processing-error>{{ error }}</PrksInlineMessage>
        <div class="prks-processing-card__actions">
          <PrksButton data-prks-edit variant="primary" :disabled="busy"
            :busy="action === 'save-import' || action === 'import' || action === 'batch'"
            :busy-label="action === 'save-import' ? t('processing.card.saving') : t('processing.queue.importing')"
            data-processing-import @click="dirty ? save(true) : emit('import')">
            {{ dirty ? t('processing.saveAndImport') : t('common.action.import') }}
          </PrksButton>
          <PrksButton type="submit" :form="`${domId}-details`" data-prks-edit :disabled="!dirty || busy" :busy="action === 'save'"
            :busy-label="t('processing.card.saving')" data-processing-save>{{ t('processing.card.saveDraft') }}</PrksButton>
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
      </div>
      <div
        v-if="previewing" :id="`${domId}-pdf`" class="prks-processing-card__pdf"
        :role="beside ? 'group' : 'tabpanel'" :aria-labelledby="beside ? undefined : `${domId}-tab-pdf`"
        :aria-label="beside ? t('processing.card.previewOf', { file: item.original_filename }) : undefined"
      >
        <p class="meta-row" :class="{ 'prks-sr-only': beside || !taken() }" role="status" data-processing-taken>{{ taken() }}</p>
        <PrksInlineMessage v-if="previewError()" tone="error" status data-processing-preview-error>{{ previewError() }}</PrksInlineMessage>
        <div v-if="mediaProblem" class="prks-processing-card__problem" role="alert" data-processing-media-problem>
          <template v-if="mediaProblem === 'offline'">
            <span>{{ videoName ? t('video.offlineText') : t('sound.offlineText') }}</span>
            <PrksButton size="sm" @click="mediaAgain">{{ t('common.action.retry') }}</PrksButton>
          </template>
          <template v-else>
            <span>{{ mediaProblem === 'sound' ? t('video.onlySoundText') : videoName ? t('video.unplayableText', { format: videoName }) : t('sound.unplayableText', { format: formatName(item.media_format!) }) }}</span>
            <a class="prks-btn prks-btn--secondary prks-btn--sm" :href="processingItemSoundUrl(item.id)" :download="item.original_filename">{{ videoName ? t('video.download') : t('sound.download') }}</a>
          </template>
        </div>
        <p v-if="bookProblem" class="meta-row" data-processing-book-problem>{{ bookProblem }}</p>
        <img v-else-if="pictureName || isBook" class="prks-processing-card__picture" :src="processingItemThumbnailUrl(item.id)" :alt="item.original_filename" data-processing-picture @error="noCover = isBook">
        <video v-else-if="videoName" ref="media" class="prks-processing-card__video" controls playsinline preload="metadata" :src="processingItemSoundUrl(item.id)" :aria-label="item.original_filename" data-processing-video @error="mediaFailed" @loadedmetadata="mediaKnown" @play="previewPlays($event.target as HTMLMediaElement)"></video>
        <TextPreview v-else-if="textName" :source="processingItemSoundUrl(item.id)" />
        <audio v-else-if="item.media_format" ref="media" class="prks-processing-card__sound" controls preload="metadata" :src="processingItemSoundUrl(item.id)" :aria-label="item.original_filename" data-processing-sound @error="mediaFailed" @loadedmetadata="mediaKnown" @play="previewPlays($event.target as HTMLMediaElement)"></audio>
        <div v-else ref="previewHost" class="prks-processing-card__preview" data-processing-preview-host></div>
      </div>
    </div>
  </article>
</template>

<style scoped>
.prks-processing-card {
  min-width: 0;
  padding: var(--space-md);
}
.prks-processing-card__core {
  container: review-form / inline-size;
  width: 100%;
  max-width: none;
}
.prks-processing-card__fields {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--space-sm);
}
.prks-processing-card__fields > * {
  min-width: 0;
}
.prks-processing-card__core :deep(:is(input[type="text"], select)) {
  width: 100%;
  max-width: none;
}
@container review-form (min-width: 250px) {
  .prks-processing-card__fields { grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); }
  .prks-processing-card__fields > * { grid-column: 1 / -1; }
  .prks-processing-card__fields > .prks-field:has([data-field="author_text"]) { grid-column: 1; }
  .prks-processing-card__fields > .prks-field:has([data-field="year"]) { grid-column: 2; }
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
@container review-form (max-width: 439px) {
  .prks-processing-card__actions :deep([data-processing-import]) {
    flex: 1 1 7rem;
    min-width: 0;
    white-space: normal;
    overflow-wrap: anywhere;
    height: auto;
  }
}

.prks-processing-card__tabs { margin-bottom: var(--space-sm); padding: 0; }
.prks-processing-card__foot {
  container: review-form / inline-size;
  position: sticky;
  /* A sticky box keeps clear of the page's own bottom padding. */
  bottom: -18px;
  z-index: 1;
  padding-block: var(--space-sm);
  border-top: 1px solid var(--border);
  background: var(--surface);
}
/* Under the form and under the PDF alike; the keyboard reaches it before the PDF. */
.prks-processing-card:not(.prks-processing-card--beside) .prks-processing-card__body { display: flex; flex-direction: column; }
.prks-processing-card:not(.prks-processing-card--beside) .prks-processing-card__foot { order: 1; }
.prks-processing-card__foot .meta-row { min-height: 1lh; margin: var(--space-xs) 0 0; }
.prks-processing-card__preview {
  position: relative;
  width: 100%;
  height: 70dvh;
  min-height: 20rem;
  border: 1px solid var(--border);
}
.prks-processing-card--beside {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  padding-block-end: 0;
}
.prks-processing-card--beside .prks-processing-card__body {
  display: grid;
  flex: 1;
  grid-template: minmax(0, 1fr) auto / minmax(17rem, 2fr) minmax(0, 3fr);
  column-gap: var(--space-md);
  min-height: 0;
}
.prks-processing-card--beside .prks-processing-card__core {
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.prks-processing-card--beside .prks-processing-card__fields {
  flex: 1;
  align-content: start;
  min-height: 0;
  /* Room for the focus outline of a field at the edge. */
  margin: calc(-1 * var(--space-xs));
  padding: var(--space-xs);
  overflow: auto;
}
.prks-processing-card--beside .prks-processing-card__foot { position: static; }
.prks-processing-card--beside .prks-processing-card__pdf {
  grid-area: 1 / 2 / 3 / 3;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}
.prks-processing-card--beside .prks-processing-card__preview {
  flex: 1;
  height: auto;
  min-height: 0;
  border-block: 0;
  border-inline-end: 0;
}
.prks-processing-card__picture { display: block; max-width: 100%; max-height: 100%; margin: auto; object-fit: contain; }
.prks-processing-card__sound { display: block; width: 100%; }
.prks-processing-card__problem { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); padding-block: var(--space-sm); }
.prks-processing-card__video { display: block; width: 100%; max-height: 60vh; background: #000; }
</style>
