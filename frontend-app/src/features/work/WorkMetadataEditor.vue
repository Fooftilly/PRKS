<script setup lang="ts">
import { revealAboveStickyActions } from '../../components/stickyActions'
import { VIDEO_DOC_TYPES } from '../../domain/work-format'
import { t } from '../../i18n'
import { workStatusLabel } from '../../domain/labels'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { isWorkStatus, WORK_STATUSES } from '../../domain/work-status'
import { LOOKUP_FIELDS, type LookupField } from '../../api/metadata-lookup'
import MetadataLookup from './MetadataLookup.vue'
import { languageChoices } from './languages'
import PlaceSuggestions from './PlaceSuggestions.vue'
import CitationStyleChoices from '../citations/CitationStyleChoices.vue'
import { loadImportedStyles } from '../citations/styles'
import { workMetaGroupFields, type WorkMetaDraft, type WorkMetaField } from './metadata-draft'
import type { WorkMetadataChrome, WorkMetadataConflict, WorkMetadataGroupChrome } from './metadata-session'
import WorkConflictChoice from './WorkConflictChoice.vue'

const props = defineProps<{
  workId: string
  /** The kind of the source, or 'reader' for a player that also shows books. */
  formKind: string
  draft: WorkMetaDraft
  baseline?: WorkMetaDraft
  chrome: WorkMetadataChrome
}>()

const emit = defineEmits<{
  focusField: [field: string]
  blurField: [field: string]
  updateField: [field: WorkMetaField, value: string]
}>()

const CHANNEL_FIELDS: readonly WorkMetaField[] = ['author_text', 'year', 'published_date', 'citation_style', 'my_summary']
const isVideo = props.formKind === 'video'
const hasPlayer = isVideo || props.formKind === 'reader'
const isSound = isVideo || props.formKind === 'audio' || props.formKind === 'video_file'
const filled = (...fields: WorkMetaField[]) => fields.some((field) => props.draft[field] || props.baseline?.[field])
const isArchival = computed(() => props.draft.doc_type === 'archival')
/** A video that is only a page of a site has a channel and a date. */
const isOnline = computed(() => isVideo && props.draft.doc_type === 'online')
const publication = computed(() => !isOnline.value || filled(...workMetaGroupFields('bib', 'video').filter((field) => !CHANNEL_FIELDS.includes(field))))
/** What a recording or an archive document cannot have stays out of its form, unless the field is filled. */
const published = (...fields: WorkMetaField[]) => (!isSound && !isArchival.value) || filled(...fields)
const archiveFields = [
  { field: 'archive_name', id: 'meta-archive-name', label: 'fieldLabel.work.archiveName', most: 200 },
  { field: 'archive_collection', id: 'meta-archive-collection', label: 'fieldLabel.work.archiveCollection', most: 200 },
  { field: 'archive_box', id: 'meta-archive-box', label: 'fieldLabel.work.archiveBox', most: 100 },
  { field: 'archive_folder', id: 'meta-archive-folder', label: 'fieldLabel.work.archiveFolder', most: 100 },
] as const
const asksArchive = computed(() => isArchival.value || filled(...archiveFields.map(({ field }) => field)))
const asksPermission = computed(() => (isSound && !isVideo) || props.draft.doc_type === 'interview' || props.draft.doc_type === 'audio'
  || !!props.draft.quote_permission || !!props.baseline?.quote_permission)
const docMenuReady = ref(false)

function group(name: string): WorkMetadataGroupChrome | undefined {
  return props.chrome.groups[name]
}

function fieldOff(field: WorkMetaField): boolean {
  const spec = groupForField(field)?.fields[field]
  if (!spec) return true
  return !!spec.disabled
}

const statusSection = ref<HTMLElement | null>(null)
// The shortcut may focus the group while the revision is loading. Only move
// focus on to the selected radio if the user is still on that group.
watch(() => fieldOff('status'), (off) => {
  const section = statusSection.value
  if (!off && section && document.activeElement === section) {
    section.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus()
  }
}, { flush: 'post' })

/** "Write a summary" focuses this section while the fields load. */
const summarySection = ref<HTMLElement | null>(null)
watch(() => fieldOff('my_summary'), (off) => {
  const section = summarySection.value
  if (!off && section && document.activeElement === section) section.querySelector('textarea')?.focus()
}, { flush: 'post' })

function fieldTitle(field: WorkMetaField): string {
  return groupForField(field)?.fields[field]?.title || ''
}

function groupForField(field: WorkMetaField): WorkMetadataGroupChrome | undefined {
  if (field === 'title' || field === 'doc_type') return group('identity')
  if (field === 'status') return group('status')
  if (field === 'source_url' && hasPlayer) return group('source')
  return group('bib')
}

function invalid(field: string): boolean {
  return props.chrome.fieldError?.field === field
}

function errorText(field: string): string {
  return invalid(field) ? props.chrome.fieldError?.message || '' : ''
}

const languages = computed(languageChoices)
const publicationFields = ['location', 'edition', 'journal', 'volume', 'issue', 'pages'] as const
const publicationConflict = computed(() => conflicts('bib').some((c) => (publicationFields as readonly string[]).includes(c.field)))
const publicationFilled = computed(() => publicationFields.filter((field) => props.draft[field]).length)
const publicationOpen = ref(isSound || publicationConflict.value || publicationFilled.value > 0)
watch([publicationConflict, publicationFilled], ([conflict, filled], [, previous]) => {
  if (conflict || (filled && !previous)) publicationOpen.value = true
})

function saveDisabled(name: string): boolean {
  const spec = group(name)
  if (!spec) return true
  return spec.saveDisabled !== false
}

function conflicts(name: string): readonly WorkMetadataConflict[] {
  return group(name)?.conflicts || []
}

const editor = ref<HTMLElement | null>(null)
const conflictIds = computed(() => ['identity', 'status', ...(hasPlayer ? ['source'] : []), 'bib']
  .flatMap((name) => conflicts(name).map((item) => item.opId)))
// Remember the successor on focus, before the footer takes focus or
// resolving the current field removes its row.
let nextId: string | undefined
function trackConflict(id: string): void {
  const ids = conflictIds.value
  nextId = ids[(ids.indexOf(id) + 1) % ids.length]
}

function nextConflict(): void {
  const ids = conflictIds.value
  if (!ids.length) return
  const index = Math.max(0, ids.indexOf(nextId ?? ''))
  const target = editor.value?.querySelectorAll<HTMLElement>('[data-work-decision]')[index]
  if (!target) return
  target.focus({ preventScroll: true })
  target.scrollIntoView({ block: 'center', inline: 'nearest' })
}

function groupDirty(name: string): boolean {
  const baseline = props.baseline
  if (!baseline) return false
  const fields: readonly WorkMetaField[] = name === 'source' ? ['source_url'] : workMetaGroupFields(name, props.formKind)
  return fields.some((field) => String(props.draft[field] ?? '') !== String(baseline[field] ?? ''))
}

function statusLine(name: string): string {
  const spec = group(name)
  if (!spec) return ''
  if (!groupDirty(name)) return spec.status || ''
  const keep = spec.hasError || spec.conflicts.length > 0 || spec.saveDisabled
  return keep && spec.status ? t('work.meta.statusUnsaved', { status: spec.status }) : t('work.meta.unsaved')
}

const editsSaveDisabled = computed(() => ['identity', 'status', 'bib'].every(saveDisabled))

function setField(field: WorkMetaField, value: string): void {
  emit('updateField', field, value)
}

const onPaper = computed(() => props.draft.copy_kind === 'paper')

/** Without the paper copy its place and date say nothing, so they go with it. */
function setPaper(on: boolean): void {
  setField('copy_kind', on ? 'paper' : '')
  if (on) return
  setField('copy_place', '')
  setField('borrowed_until', '')
}

const lookupAccepts = computed(() => LOOKUP_FIELDS.filter((field) => !fieldOff(field)))
const lookupCurrent = computed(() => Object.fromEntries(LOOKUP_FIELDS.map((field) => [field, props.draft[field]])))

function applyLookup(values: Partial<Record<LookupField, string>>): void {
  for (const field of LOOKUP_FIELDS) {
    const value = values[field]
    if (value !== undefined) setField(field, value)
  }
}

function onInput(field: WorkMetaField, event: Event): void {
  const target = event.target
  if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return
  setField(field, target.value)
}

const titleField = ref<HTMLTextAreaElement | null>(null)

/** The field grows over several lines, but a title is one line of text. */
function onTitleInput(event: Event): void {
  const field = event.target as HTMLTextAreaElement
  if (/[\r\n]/.test(field.value)) {
    const oneLine = (text: string) => text.replace(/\s*[\r\n]+\s*/g, ' ')
    const caret = oneLine(field.value.slice(0, field.selectionStart)).length
    field.value = oneLine(field.value)
    field.setSelectionRange(caret, caret)
  }
  setField('title', field.value)
}

function onTitleEnter(event: KeyboardEvent): void {
  // While a word is composed, Enter confirms its characters.
  if (!event.isComposing) event.preventDefault()
}

function fitTitle(): void {
  if (titleField.value) window.prksAutosizeTextarea?.(titleField.value)
}
watch(() => props.draft.title, () => void nextTick(fitTitle))
let titleWidth = 0
let titleSize: ResizeObserver | undefined

function chooseStatus(value: string): void {
  if (fieldOff('status')) return
  setField('status', value)
}

const statusTabStop = computed(() => isWorkStatus(props.draft.status) ? props.draft.status : WORK_STATUSES[0])

function moveStatus(event: KeyboardEvent, index: number): void {
  if (event.altKey || event.ctrlKey || event.metaKey || fieldOff('status')) return
  const count = WORK_STATUSES.length
  let next: number
  switch (event.key) {
    case 'ArrowLeft':
    case 'ArrowUp': next = (index + count - 1) % count; break
    case 'ArrowRight':
    case 'ArrowDown': next = (index + 1) % count; break
    case 'Home': next = 0; break
    case 'End': next = count - 1; break
    default: return
  }
  event.preventDefault()
  const button = event.currentTarget as HTMLButtonElement
  button.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus()
  chooseStatus(WORK_STATUSES[next])
}

function statusIcon(label: string): string {
  const fn = window.prksProgressStatusIconHtml
  return typeof fn === 'function' ? fn(label, { size: 'sm' }) : ''
}

function saveEdits(): void {
  if (editsSaveDisabled.value) return
  const save = window.prksSaveWorkMetadataEdits
  if (typeof save === 'function') void save(props.workId)
}

function onKeydown(event: KeyboardEvent): void {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return
  if (event.key !== 'Enter' && window.prksShortcutLetter?.(event) !== 's') return
  event.preventDefault()
  saveEdits()
}

function saveSource(): void {
  const save = window.prksSaveWorkSource
  if (typeof save === 'function') void save(props.workId)
}

function resolveField(conflict: WorkMetadataConflict, apply: boolean): void {
  const resolve = window.prksResolveWorkMetadataFieldConflict
  if (typeof resolve === 'function') void resolve(conflict.opId, apply, conflict.group)
}

function resolveSource(conflict: WorkMetadataConflict, apply: boolean): void {
  const resolve = window.prksResolveWorkSourceConflict
  if (typeof resolve === 'function') void resolve(conflict.opId, apply)
}

function onFocus(field: WorkMetaField): void {
  emit('focusField', field)
}

function onBlur(field: WorkMetaField): void {
  emit('blurField', field)
}

function closeEditor(): void {
  const close = window.prksCancelWorkMetaEdit
  if (typeof close === 'function') void close()
}

function docTypeDisabled(): boolean {
  return fieldOff('doc_type')
}

function syncDocTypeMenu(): void {
  const hidden = document.getElementById('meta-doc-type')
  const init = window.initPrksDocTypeMenu
  if (!hidden || typeof init !== 'function') return
  const before = props.draft.doc_type
  init('meta-doc-type', { disabled: docTypeDisabled(), selectedValue: before || 'article', first: isVideo || props.formKind === 'video_file' ? VIDEO_DOC_TYPES : [] })
  const shown = hidden instanceof HTMLInputElement ? hidden.value : before
  if (shown && shown !== props.draft.doc_type) setField('doc_type', shown)
}

onMounted(() => {
  // The picker lists the Library's imported styles; without a connection it lists the shipped ones.
  loadImportedStyles().catch(() => undefined)
  syncDocTypeMenu()
  const hidden = document.getElementById('meta-doc-type')
  const wrap = hidden?.closest('.prks-doc-type-menu')
  wrap?.addEventListener('click', () => {
    if (!(hidden instanceof HTMLInputElement)) return
    setField('doc_type', hidden.value)
  })
  docMenuReady.value = true
  if (titleField.value && typeof ResizeObserver === 'function') {
    titleSize = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width === titleWidth) return
      titleWidth = entry.contentRect.width
      fitTitle()
    })
    titleSize.observe(titleField.value)
  }
  const panel = document.getElementById('panel-content')
  if (panel && typeof window.prksBindAutosizeTextareas === 'function') window.prksBindAutosizeTextareas(panel)
  if (typeof window.prksRefreshIcons === 'function') window.prksRefreshIcons(panel)
})

onBeforeUnmount(() => titleSize?.disconnect())

watch(docTypeDisabled, () => {
  syncDocTypeMenu()
})

/* The label and listbox are imperative. An acknowledgement can change
 * draft.doc_type without a click, so the menu has to follow that value.
 * syncDocTypeMenu keeps its equality check so this watch does not loop. */
watch(() => props.draft.doc_type, () => {
  syncDocTypeMenu()
})
</script>

<template>
  <div ref="editor" class="doc-meta-card form-pane doc-meta-card--editing work-meta-editor" @keydown="onKeydown" @focusin="revealAboveStickyActions">
    <div class="card-heading-row">
      <h3 class="doc-meta-card__accent-title">{{ t('work.meta.heading') }}</h3>
      <PrksIconButton variant="ghost" class="inline-action-btn inline-action-btn--close" :label="t('work.meta.close')" @click="closeEditor"><span aria-hidden="true">&times;</span></PrksIconButton>
    </div>

    <section class="work-meta-editor__section" data-prks-role="work-identity-editor">
      <h4>{{ t('work.meta.identity') }}</h4>
      <PrksField v-slot="{ labelledBy, describedBy }" :label="t('work.meta.title')" for-id="meta-title" :error="errorText('title')">
      <textarea
        id="meta-title"
        ref="titleField"
        class="work-meta-editor__title"
        rows="1"
        data-prks-work-field="title"
        :value="draft.title"
        @input="onTitleInput"
        @keydown.enter.exact="onTitleEnter"
        :disabled="fieldOff('title')"
        :title="fieldTitle('title')"
        :aria-invalid="invalid('title') ? 'true' : undefined"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
        @focus="onFocus('title')"
        @blur="onBlur('title')"
      ></textarea>
      </PrksField>

      <label id="meta-doc-type-label" for="meta-doc-type-trigger">{{ t('work.meta.docType') }}</label>
      <div class="prks-doc-type-menu combobox-container">
        <input id="meta-doc-type" type="hidden" name="meta-doc-type" data-prks-work-field="doc_type" :value="draft.doc_type">
        <button
          id="meta-doc-type-trigger"
          type="button"
          class="prks-doc-type-menu__trigger"
          aria-haspopup="listbox"
          aria-expanded="false"
          aria-controls="meta-doc-type-listbox"
          aria-labelledby="meta-doc-type-label meta-doc-type-value"
          :disabled="docTypeDisabled()"
        >
          <span id="meta-doc-type-value" class="prks-doc-type-menu__label">{{ t('work.meta.docTypeDefault') }}</span>
          <span class="prks-doc-type-menu__caret"></span>
        </button>
        <div id="meta-doc-type-listbox" class="prks-doc-type-menu__panel hidden" role="listbox" :aria-label="t('work.meta.docTypeMenu')"></div>
      </div>
      <div class="meta-row" data-prks-role="work-identity-sync" aria-live="polite">
        <span>{{ statusLine('identity') }}</span>
        <WorkConflictChoice
          v-for="conflict in conflicts('identity')"
          :key="conflict.opId"
          :data-prks-work-field-conflict="conflict.field"
          :conflict="conflict"
          @focusin="trackConflict(conflict.opId)"
          @resolve="resolveField(conflict, $event)"
        />
      </div>
    </section>

    <section ref="statusSection" class="work-meta-editor__section" data-prks-role="work-status-editor" tabindex="-1">
      <h4>{{ t('work.meta.progress') }}</h4>
      <div class="prks-work-upload-status-field">
        <div class="prks-segmented-wrap prks-segmented-wrap--status-row">
          <input id="meta-status" type="hidden" data-prks-work-field="status" :value="draft.status">
          <div class="prks-segmented prks-segmented--status prks-segmented--single-row" role="radiogroup" :aria-label="t('work.meta.status')">
            <button
              v-for="(label, index) in WORK_STATUSES"
              :key="label"
              type="button"
              class="prks-segmented__btn"
              :class="{ 'prks-segmented__btn--active': draft.status === label }"
              :data-value="label"
              role="radio"
              :aria-checked="draft.status === label ? 'true' : 'false'"
              :aria-label="workStatusLabel(label)"
              :title="workStatusLabel(label)"
              :disabled="fieldOff('status')"
              :tabindex="statusTabStop === label ? 0 : -1"
              @keydown="moveStatus($event, index)"
              @click="chooseStatus(label)"
            >
              <span class="prks-segmented__btn-icon" v-html="statusIcon(label)"></span>
              <span class="prks-segmented__btn-label">{{ workStatusLabel(label) }}</span>
            </button>
          </div>
        </div>
      </div>
      <div class="meta-row" data-prks-role="work-status-sync" aria-live="polite">
        <span>{{ statusLine('status') }}</span>
        <WorkConflictChoice
          v-for="conflict in conflicts('status')"
          :key="conflict.opId"
          :data-prks-work-field-conflict="conflict.field"
          :conflict="conflict"
          @focusin="trackConflict(conflict.opId)"
          @resolve="resolveField(conflict, $event)"
        />
      </div>
    </section>

    <section v-if="hasPlayer" class="work-meta-editor__section" data-prks-role="work-source-editor">
      <h4>{{ isVideo ? t('work.meta.videoSource') : t('work.meta.readerSource') }}</h4>
      <PrksField
        v-slot="{ labelledBy, describedBy }"
        :label="isVideo ? t('work.meta.videoUrl') : t('work.meta.readerUrl')"
        for-id="meta-video-url"
        :error="errorText('source_url')"
        :help="isVideo ? t('work.meta.videoHelp') : t('work.meta.readerHelp')"
      >
      <input
        id="meta-video-url"
        type="url"
        :placeholder="isVideo ? 'https://www.youtube.com/watch?v=…' : 'https://…'"
        translate="no"
        autocomplete="off"
        :value="draft.source_url"
        @input="onInput('source_url', $event)"
        :disabled="fieldOff('source_url')"
        :title="fieldTitle('source_url')"
        :aria-invalid="invalid('source_url') ? 'true' : undefined"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
        @focus="onFocus('source_url')"
        @blur="onBlur('source_url')"
      >
      </PrksField>
      <div class="prks-form-actions form-actions">
        <PrksButton id="save-work-source-btn" :disabled="saveDisabled('source')" @click="saveSource">{{ isVideo ? t('work.meta.saveSource') : t('work.meta.saveReaderSource') }}</PrksButton>
      </div>
      <div class="meta-row" data-prks-role="work-source-sync" aria-live="polite">
        <span>{{ statusLine('source') }}</span>
        <WorkConflictChoice
          v-for="conflict in conflicts('source')"
          :key="conflict.opId"
          data-prks-work-source-conflict=""
          :conflict="conflict"
          @focusin="trackConflict(conflict.opId)"
          @resolve="resolveSource(conflict, $event)"
        />
      </div>
    </section>

    <section class="work-meta-editor__section" data-prks-role="work-bib-editor">
      <h4>{{ isOnline ? t('work.meta.channel') : t('work.meta.bibliographic') }}</h4>
      <PrksField
        v-slot="{ labelledBy, describedBy }"
        :label="isOnline ? t('work.meta.channelName') : t('work.meta.authorText')"
        for-id="meta-author-text"
        :help="isOnline ? undefined : t('work.meta.authorTextHelp')"
      >
      <input
        id="meta-author-text"
        type="text"
        data-prks-work-field="author_text"
        autocomplete="off"
        :value="draft.author_text"
        @input="onInput('author_text', $event)"
        :disabled="fieldOff('author_text')"
        :title="fieldTitle('author_text')"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
        @focus="onFocus('author_text')"
        @blur="onBlur('author_text')"
      >
      </PrksField>

      <div class="work-meta-editor__row">
      <div class="form-grid-2 form-grid-2--compact">
        <PrksField v-slot="{ labelledBy, describedBy }" :label="t('work.meta.year')" for-id="meta-year">
          <input id="meta-year" type="text" data-prks-work-field="year" :value="draft.year" @input="onInput('year', $event)" :disabled="fieldOff('year')" :title="fieldTitle('year')" :aria-labelledby="labelledBy" :aria-describedby="describedBy" @focus="onFocus('year')" @blur="onBlur('year')">
        </PrksField>
        <PrksField v-slot="{ labelledBy, describedBy }" :label="isSound && !isOnline ? t('work.meta.recordedDate') : isArchival ? t('work.meta.documentDate') : t('work.meta.publishedDate')" for-id="meta-date" :error="errorText('published_date')">
          <input
            id="meta-date"
            type="text"
            data-prks-work-field="published_date"
            :placeholder="t('work.meta.datePlaceholder')"
            inputmode="numeric"
            autocomplete="off"
            :value="draft.published_date"
            @input="onInput('published_date', $event)"
            :disabled="fieldOff('published_date')"
            :title="fieldTitle('published_date')"
            :aria-invalid="invalid('published_date') ? 'true' : undefined"
            :aria-labelledby="labelledBy"
            :aria-describedby="describedBy"
            @focus="onFocus('published_date')"
            @blur="onBlur('published_date')"
          >
        </PrksField>
      </div>

      <PrksField v-if="publication && (!isArchival || filled('publisher'))" v-slot="{ labelledBy, describedBy }" :label="t('work.meta.publisher')" for-id="meta-publisher">
      <input id="meta-publisher" type="text" data-prks-work-field="publisher" :value="draft.publisher" @input="onInput('publisher', $event)" :disabled="fieldOff('publisher')" :title="fieldTitle('publisher')" :aria-labelledby="labelledBy" :aria-describedby="describedBy" @focus="onFocus('publisher')" @blur="onBlur('publisher')">
      </PrksField>
      </div>

      <template v-if="publication">
      <fieldset v-if="asksArchive" class="work-archive" data-archive-place>
        <legend>{{ t('work.meta.archivePlace') }}</legend>
        <p v-if="isArchival" class="meta-row">{{ t('work.meta.archiveHelp') }}</p>
        <div class="form-grid-2 form-grid-2--compact">
          <PrksField v-for="one in archiveFields" :key="one.field" v-slot="{ labelledBy, describedBy }" :label="t(one.label)" :for-id="one.id">
            <input
              :id="one.id" type="text" :maxlength="one.most" :data-prks-work-field="one.field" autocomplete="off" dir="auto"
              :value="draft[one.field]" :disabled="fieldOff(one.field)" :title="fieldTitle(one.field)" :aria-labelledby="labelledBy" :aria-describedby="describedBy"
              @input="onInput(one.field, $event)" @focus="onFocus(one.field)" @blur="onBlur(one.field)"
            >
          </PrksField>
        </div>
      </fieldset>

      <PrksField v-slot="{ labelledBy, describedBy }" :label="t('work.meta.language')" for-id="meta-language">
      <select id="meta-language" data-prks-work-field="language" :value="draft.language" @change="setField('language', ($event.target as HTMLSelectElement).value)" :disabled="fieldOff('language')" :title="fieldTitle('language')" :aria-labelledby="labelledBy" :aria-describedby="describedBy" @focus="onFocus('language')" @blur="onBlur('language')">
        <option value="">{{ t('work.meta.languageUnset') }}</option>
        <option v-for="each in languages" :key="each.code" :value="each.code">{{ each.name }}</option>
      </select>
      </PrksField>

      <details v-if="!isArchival || filled(...publicationFields)" class="work-publication" :open="publicationOpen" @toggle="publicationOpen = ($event.target as HTMLDetailsElement).open">
        <summary>
          {{ t('work.meta.publication') }}
          <span v-if="publicationFilled" class="meta-row">{{ t('common.countSet', { count: publicationFilled }) }}</span>
        </summary>
        <div class="work-meta-editor__row">
        <PrksField
          v-slot="{ labelledBy, describedBy }"
          :label="isSound ? t('work.meta.recordedPlace') : t('work.meta.location')"
          for-id="meta-location"
          :help="isSound ? undefined : t('work.meta.locationHelp')"
        >
        <input id="meta-location" type="text" data-prks-work-field="location" :placeholder="isSound ? undefined : t('work.meta.locationPlaceholder')" autocomplete="off" :value="draft.location" @input="onInput('location', $event)" :disabled="fieldOff('location')" :title="fieldTitle('location')" :aria-labelledby="labelledBy" :aria-describedby="describedBy" @focus="onFocus('location')" @blur="onBlur('location')">
        </PrksField>

        <PrksField v-if="published('edition')" v-slot="{ labelledBy, describedBy }" :label="t('work.meta.edition')" for-id="meta-edition">
        <input id="meta-edition" type="text" data-prks-work-field="edition" :placeholder="t('work.meta.editionPlaceholder')" autocomplete="off" :value="draft.edition" @input="onInput('edition', $event)" :disabled="fieldOff('edition')" :title="fieldTitle('edition')" :aria-labelledby="labelledBy" :aria-describedby="describedBy" @focus="onFocus('edition')" @blur="onBlur('edition')">
        </PrksField>
        </div>

        <div class="work-meta-editor__row">
        <PrksField v-slot="{ labelledBy, describedBy }" :label="isSound ? t('work.meta.program') : t('work.meta.journal')" for-id="meta-journal">
        <input id="meta-journal" type="text" data-prks-work-field="journal" :value="draft.journal" @input="onInput('journal', $event)" :disabled="fieldOff('journal')" :title="fieldTitle('journal')" :aria-labelledby="labelledBy" :aria-describedby="describedBy" @focus="onFocus('journal')" @blur="onBlur('journal')">
        </PrksField>

        <div v-if="published('volume', 'issue', 'pages')" class="work-meta-editor__issue">
          <PrksField v-slot="{ labelledBy, describedBy }" :label="t('work.meta.volume')" for-id="meta-volume">
            <input id="meta-volume" type="text" data-prks-work-field="volume" :value="draft.volume" @input="onInput('volume', $event)" :disabled="fieldOff('volume')" :title="fieldTitle('volume')" :aria-labelledby="labelledBy" :aria-describedby="describedBy" @focus="onFocus('volume')" @blur="onBlur('volume')">
          </PrksField>
          <PrksField v-slot="{ labelledBy, describedBy }" :label="t('work.meta.issue')" for-id="meta-issue">
            <input id="meta-issue" type="text" data-prks-work-field="issue" :value="draft.issue" @input="onInput('issue', $event)" :disabled="fieldOff('issue')" :title="fieldTitle('issue')" :aria-labelledby="labelledBy" :aria-describedby="describedBy" @focus="onFocus('issue')" @blur="onBlur('issue')">
          </PrksField>
        <PrksField v-slot="{ labelledBy, describedBy }" :label="t('work.meta.pages')" for-id="meta-pages">
          <input id="meta-pages" type="text" data-prks-work-field="pages" :value="draft.pages" @input="onInput('pages', $event)" :disabled="fieldOff('pages')" :title="fieldTitle('pages')" :aria-labelledby="labelledBy" :aria-describedby="describedBy" @focus="onFocus('pages')" @blur="onBlur('pages')">
        </PrksField>
        </div>
        </div>
      </details>

      <div class="work-meta-editor__row">
      <div v-if="published('isbn')" class="work-meta-editor__lookup">
      <PrksField v-slot="{ labelledBy, describedBy }" :label="t('work.meta.isbn')" for-id="meta-isbn">
        <input id="meta-isbn" type="text" data-prks-work-field="isbn" :value="draft.isbn" @input="onInput('isbn', $event)" :disabled="fieldOff('isbn')" :title="fieldTitle('isbn')" :aria-labelledby="labelledBy" :aria-describedby="describedBy" @focus="onFocus('isbn')" @blur="onBlur('isbn')">
      </PrksField>
      <MetadataLookup kind="isbn" :value="draft.isbn" :current="lookupCurrent" :accepts="lookupAccepts" :disabled="fieldOff('isbn')" id-prefix="meta" @apply="applyLookup" />
      </div>
      <div class="work-meta-editor__lookup">
      <PrksField v-slot="{ labelledBy, describedBy }" :label="t('work.meta.doi')" for-id="meta-doi">
      <input id="meta-doi" type="text" data-prks-work-field="doi" :value="draft.doi" @input="onInput('doi', $event)" :disabled="fieldOff('doi')" :title="fieldTitle('doi')" :aria-labelledby="labelledBy" :aria-describedby="describedBy" @focus="onFocus('doi')" @blur="onBlur('doi')">
      </PrksField>
      <MetadataLookup kind="doi" :value="draft.doi" :current="lookupCurrent" :accepts="lookupAccepts" :disabled="fieldOff('doi')" id-prefix="meta" @apply="applyLookup" />
      </div>
      </div>

      <PrksField
        v-if="!hasPlayer"
        v-slot="{ labelledBy, describedBy }"
        :label="t('work.meta.sourceUrl')"
        for-id="meta-source-url"
        :help="t('work.meta.sourceUrlHelp')"
      >
      <input
        id="meta-source-url"
        type="url"
        data-prks-work-field="source_url"
        placeholder="https://…"
        translate="no"
        autocomplete="off"
        :value="draft.source_url"
        @input="onInput('source_url', $event)"
        :disabled="fieldOff('source_url')"
        :title="fieldTitle('source_url')"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
        @focus="onFocus('source_url')"
        @blur="onBlur('source_url')"
      >
      </PrksField>

      <PrksField v-slot="{ labelledBy, describedBy }" :label="t('work.meta.abstract')" for-id="meta-abstract">
      <textarea
        id="meta-abstract"
        class="textarea-md"
        data-prks-work-field="abstract"
        :value="draft.abstract"
        @input="onInput('abstract', $event)"
        :disabled="fieldOff('abstract')"
        :title="fieldTitle('abstract')"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
        @focus="onFocus('abstract')"
        @blur="onBlur('abstract')"
      ></textarea>
      </PrksField>

      <PrksField
        v-if="asksPermission"
        v-slot="{ labelledBy, describedBy }"
        :label="t('fieldLabel.work.quotePermission')"
        for-id="meta-quote-permission"
        :help="t('work.meta.quotePermissionHelp')"
      >
        <input
          id="meta-quote-permission" type="text" maxlength="300" data-prks-work-field="quote_permission" autocomplete="off"
          :placeholder="t('work.meta.quotePermissionPlaceholder')" :value="draft.quote_permission" :disabled="fieldOff('quote_permission')"
          :title="fieldTitle('quote_permission')" :aria-labelledby="labelledBy" :aria-describedby="describedBy"
          @input="onInput('quote_permission', $event)" @focus="onFocus('quote_permission')" @blur="onBlur('quote_permission')"
        >
      </PrksField>

      <PrksField
        v-if="!hasPlayer && (!isSound || filled('thumb_page'))"
        v-slot="{ labelledBy, describedBy }"
        :label="t('work.meta.thumbPage')"
        for-id="meta-thumb-page"
        :error="errorText('thumb_page')"
        :help="t('work.meta.thumbPageHelp')"
      >
      <input
        id="meta-thumb-page"
        type="number"
        data-prks-work-field="thumb_page"
        min="1"
        step="1"
        inputmode="numeric"
        placeholder="1"
        :value="draft.thumb_page"
        @input="onInput('thumb_page', $event)"
        :disabled="fieldOff('thumb_page')"
        :title="fieldTitle('thumb_page')"
        :aria-invalid="invalid('thumb_page') ? 'true' : undefined"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
        @focus="onFocus('thumb_page')"
        @blur="onBlur('thumb_page')"
      >
      </PrksField>

      <label v-if="!isSound || filled('copy_kind')" class="work-paper">
        <input
          id="meta-copy-kind" type="checkbox" data-prks-work-field="copy_kind" :checked="onPaper"
          :disabled="fieldOff('copy_kind')" :title="fieldTitle('copy_kind')"
          @change="setPaper(($event.target as HTMLInputElement).checked)" @focus="onFocus('copy_kind')" @blur="onBlur('copy_kind')"
        >
        {{ t('work.paper.onPaper') }}
      </label>
      <template v-if="onPaper">
        <PrksField v-slot="{ labelledBy, describedBy }" :label="t('work.paper.place')" for-id="meta-copy-place">
          <input
            id="meta-copy-place" type="text" maxlength="200" data-prks-work-field="copy_place" autocomplete="off"
            :placeholder="t('work.paper.placePlaceholder')" :value="draft.copy_place" :disabled="fieldOff('copy_place')"
            :title="fieldTitle('copy_place')" :aria-labelledby="labelledBy" :aria-describedby="describedBy"
            @input="onInput('copy_place', $event)" @focus="onFocus('copy_place')" @blur="onBlur('copy_place')"
          >
          <PlaceSuggestions :typed="draft.copy_place" :disabled="fieldOff('copy_place')" @pick="setField('copy_place', $event)" />
        </PrksField>
        <PrksField v-slot="{ labelledBy, describedBy }" :label="t('work.paper.borrowedUntil')" for-id="meta-borrowed-until" :help="t('work.paper.borrowedHelp')" :error="errorText('borrowed_until')">
          <input
            id="meta-borrowed-until" type="text" data-prks-work-field="borrowed_until" autocomplete="off"
            :placeholder="t('work.meta.datePlaceholder')" :value="draft.borrowed_until" :disabled="fieldOff('borrowed_until')"
            :title="fieldTitle('borrowed_until')" :aria-invalid="invalid('borrowed_until') ? 'true' : undefined"
            :aria-labelledby="labelledBy" :aria-describedby="describedBy"
            @input="onInput('borrowed_until', $event)" @focus="onFocus('borrowed_until')" @blur="onBlur('borrowed_until')"
          >
        </PrksField>
      </template>
      </template>

      <div ref="summarySection" tabindex="-1" data-prks-role="work-meta-summary">
      <PrksField v-slot="{ labelledBy, describedBy }" :label="t('work.meta.mySummary')" for-id="meta-my-summary" :help="t('work.meta.mySummaryHelp')">
      <textarea
        id="meta-my-summary"
        class="textarea-md"
        data-prks-work-field="my_summary"
        :value="draft.my_summary"
        @input="onInput('my_summary', $event)"
        :disabled="fieldOff('my_summary')"
        :title="fieldTitle('my_summary')"
        :aria-labelledby="labelledBy"
        :aria-describedby="describedBy"
        @focus="onFocus('my_summary')"
        @blur="onBlur('my_summary')"
      ></textarea>
      </PrksField>
      </div>

      <div class="prks-field">
        <span class="prks-field__label">{{ t('work.meta.citationStyle') }}</span>
        <CitationStyleChoices
          id="meta-citation-style" work data-prks-work-field="citation_style"
          :value="draft.citation_style" :label="t('work.meta.citationStyle')"
          :disabled="fieldOff('citation_style')" :title="fieldTitle('citation_style')"
          aria-describedby="meta-citation-help"
          @choose="setField('citation_style', $event)"
          @focusin="onFocus('citation_style')"
          @focusout="onBlur('citation_style')"
        />
        <span id="meta-citation-help" class="prks-field__help">{{ t('work.meta.citationStyleHelp') }}</span>
      </div>

      <div class="meta-row" data-prks-role="work-bib-sync" aria-live="polite">
        <span>{{ statusLine('bib') }}</span>
        <WorkConflictChoice
          v-for="conflict in conflicts('bib')"
          :key="conflict.opId"
          :data-prks-work-field-conflict="conflict.field"
          :conflict="conflict"
          @focusin="trackConflict(conflict.opId)"
          @resolve="resolveField(conflict, $event)"
        />
      </div>
    </section>

    <div class="prks-form-actions prks-form-actions--split form-actions work-meta-editor__sticky-actions" data-prks-sticky-actions>
      <PrksButton @click="closeEditor">{{ t('common.action.close') }}</PrksButton>
      <PrksButton
        v-if="conflictIds.length"
        icon="list-checks"
        variant="ghost"
        class="work-next-conflict"
        :aria-label="t('sync.metadataEditor.nextConflict', { count: conflictIds.length })"
        :title="t('sync.metadataEditor.nextConflict', { count: conflictIds.length })"
        @click="nextConflict"
      >{{ conflictIds.length }}</PrksButton>
      <PrksButton icon="check" id="save-work-metadata-btn" variant="primary" :disabled="editsSaveDisabled" @click="saveEdits">{{ t('work.meta.save') }}</PrksButton>
    </div>
  </div>
</template>

<style scoped>
.work-next-conflict {
  font-variant-numeric: tabular-nums;
  color: var(--accent-text);
}
@media (max-width: 900px), (any-pointer: coarse) {
  .work-meta-editor__sticky-actions .prks-btn { min-height: 44px; }
}
.work-paper {
  display: flex;
  align-items: center;
  gap: var(--space-xs);
  min-height: var(--control-height-md);
}
.work-paper > input {
  flex: none;
  width: auto;
  min-height: 0;
}
.work-archive { margin: 0; padding: 0; border: 0; min-width: 0; }
.work-archive legend { padding: 0; font-size: var(--text-sm); font-weight: var(--weight-semibold); }
.work-archive > .meta-row { margin-block: var(--space-xs) var(--space-sm); }
.work-archive .form-grid-2 > :nth-child(-n + 2) { grid-column: 1 / -1; }
@container work-meta-form (min-width: 28rem) {
  .work-archive .form-grid-2 > :nth-child(-n + 2) { grid-column: auto; }
}
.work-publication {
  border-block: 1px solid var(--border);
  padding-block: var(--space-xs);
}
.work-publication summary {
  cursor: pointer;
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
  padding-block: var(--space-sm);
  overflow-wrap: anywhere;
}
.work-publication[open] > * + * { margin-block-start: var(--space-sm); }
@media (max-width: 900px), (any-pointer: coarse) {
  .work-paper { min-height: 44px; }
  .work-publication summary { min-height: 44px; padding-block: var(--space-md); }
}
</style>
