<script setup lang="ts">
/**
 * The page numbering editor (#446). ModalHost renders it as the body of the
 * `#page-labels-modal` ModalDialog; the PDF reader's Page numbering control
 * opens it through `window.prksPageLabels.open`.
 *
 * Each range starts on a PDF page and labels every page up to the next
 * range. The editor never changes page order. A save carries the revision
 * and the document version the editor read, so a mapping that changed
 * elsewhere, or a replaced PDF, is read again instead of overwritten.
 * PRKS writes every saved mapping into the stored PDF.
 */
import { t } from '../../i18n'
import I18nText from '../../i18n/I18nText'
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import PrksChoiceGroup from '../../components/PrksChoiceGroup.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { useDialogLifecycle } from '../../modal/dialogs'
import { PrksApiError } from '../../api/http'
import { requestFailureText } from '../../api/failure-text'
import { STYLES, readPageLabels, savePageLabels, type PageLabelsState } from '../../api/page-labels'
import {
  MAX_FIRST_NUMBER,
  MAX_PREFIX_CHARS,
  MAX_RANGES,
  STYLE_NAMES,
  duplicateLabels,
  labelOnePage,
  numberFrom,
  numeral,
  pageLabels,
  rangeSummaries,
  rangesOf,
  rowErrors,
  rowsOf,
  sameRanges,
  type PageLabelRange,
  type PageLabelStyle,
  type RangeField,
  type RangeRow,
} from './model'
import { beginPageLabelsRead, publishPageLabels, setPageLabelsOpener, type PageLabelsOpening } from './session'

const MODAL_ID = 'page-labels-modal'
const STALE_NOTICE = (): string => t('pageLabels.stale')
const REQUEST_FAILED = (): string => t('common.requestFailed')

function shortStyle(style: PageLabelStyle): string {
  return style === 'none' ? t('pageLabels.text') : `${numeral(style, 1)}, ${numeral(style, 2)}`
}

interface EditorWindow {
  closeModals?: () => void
  openModal?: (id: string, options?: { returnFocus?: HTMLElement | null }) => void
  prksOfflineMarkEntityChanged?: (kind: 'work', id: string, options: { refill: boolean }) => unknown
  prksMarkWorkBrowseDisplayChanged?: () => void
  prksMarkFoldersDomainChanged?: () => void
  prksMarkPeopleDomainChanged?: () => void
  prksMarkPersonGroupsDomainChanged?: () => void
  prksPassageSourceChanged?: (workId: string) => void
}

function runtime(): EditorWindow {
  return window as unknown as EditorWindow
}

/** A stored save rewrites the managed PDF: the caches that show the Work, its file size or its Passages' labels read again. */
function workChanged(workId: string): void {
  const w = runtime()
  w.prksOfflineMarkEntityChanged?.('work', workId, { refill: true })
  w.prksMarkWorkBrowseDisplayChanged?.()
  w.prksMarkFoldersDomainChanged?.()
  w.prksMarkPeopleDomainChanged?.()
  w.prksMarkPersonGroupsDomainChanged?.()
  w.prksPassageSourceChanged?.(workId)
}

const work = ref<{ id: string, title: string } | null>(null)
const currentPage = ref(1)
const state = ref<PageLabelsState | null>(null)
const rows = ref<RangeRow[]>([])
const loading = ref(false)
const loadError = ref('')
const error = ref('')
const notice = ref('')
const busy = ref(false)
let opening = 0
let pending: { work: { id: string, title: string }, pageNumber: number } | null = null

const pageCount = computed(() => state.value?.page_count ?? 0)
const here = computed(() => Math.min(Math.max(1, currentPage.value), Math.max(1, pageCount.value)))
const errors = computed(() => rowErrors(rows.value, pageCount.value))
const tooMany = computed(() => rows.value.length > MAX_RANGES)
const ranges = computed<PageLabelRange[] | null>(() => (
  errors.value.size || tooMany.value ? null : rangesOf(rows.value)
))
const labels = computed(() => (ranges.value ? pageLabels(ranges.value, pageCount.value) : null))
// Preview order follows PDF positions even when edits leave the form rows out of order.
// An unlabeled span before the first range has no row to edit.
const summaries = computed(() => {
  if (!ranges.value) return []
  const byPage = new Map(rows.value.map(row => [Number(row.page), row.key]))
  return rangeSummaries(ranges.value, pageCount.value).map(summary => ({
    ...summary, rowKey: byPage.get(summary.from),
  }))
})
const currentRange = computed(() => summaries.value.find(summary => summary.from <= here.value && here.value <= summary.to))
const duplicates = computed(() => (labels.value ? duplicateLabels(labels.value) : []))
const hereLabel = computed(() => (labels.value ? labels.value[here.value - 1].trim() : ''))
/** `native_ranges` is only what a row holds of the upload's labels: equal ranges alone do not ask for them. */
const fromPdf = ref(false)
const usesPdf = computed(() => fromPdf.value && !!ranges.value && !!state.value
  && sameRanges(ranges.value, state.value.native_ranges))
const canUsePdf = computed(() => !!state.value
  && (!usesPdf.value || state.value.source === 'custom' || state.value.native_ranges.length > 0))
const full = computed(() => rows.value.length >= MAX_RANGES)

function show(next: PageLabelsState): void {
  state.value = next
  rows.value = rowsOf(next.ranges)
  fromPdf.value = next.source !== 'custom'
}

/** The valid rows become `next`; a row with an error stays as typed. */
function setRanges(next: PageLabelRange[]): void {
  const bad = errors.value
  rows.value = [...rowsOf(next), ...rows.value.filter((row) => bad.has(row.key))]
}

function span(from: number, to: number): string {
  return from === to ? t('pageLabels.page', { from: String(from) }) : t('pageLabels.pages', { from: String(from), to: String(to) })
}

function summaryText(summary: { from: number, to: number, first: string, last: string }): string {
  const where = span(summary.from, summary.to)
  if (!summary.first.trim() && !summary.last.trim()) return t('pageLabels.noLabel', { where })
  if (summary.from === summary.to || summary.first === summary.last) return t('pageLabels.oneLabel', { where, label: summary.first })
  return t('pageLabels.labelRange', { where, first: summary.first, last: summary.last })
}

function duplicateText(entry: { label: string, pages: number[] }): string {
  const shown = entry.pages.slice(0, 6).join(', ')
  return entry.pages.length > 6
    ? t('pageLabels.duplicateMore', { label: entry.label, pages: shown })
    : t('pageLabels.duplicate', { label: entry.label, pages: shown })
}

function fieldFeedback(row: RangeRow, field: RangeField) {
  if (errors.value.get(row.key)?.[field]) {
    return { 'aria-invalid': true, 'aria-describedby': `page-labels-error-${row.key}-${field}` }
  }
  if (field === 'first' && row.style !== 'none') {
    return { 'aria-describedby': `page-labels-hint-${row.key}` }
  }
  return {}
}

function focusFirstError(): void {
  const first = errors.value.entries().next().value
  if (!first) return
  const [key, issues] = first
  const field = (['page', 'prefix', 'first'] as const).find((name) => issues[name])
  if (field) void focusRow(key, field)
}

async function focusRow(key: number, field: RangeField): Promise<void> {
  await nextTick()
  const el = document.getElementById(`page-labels-${field}-${key}`)
  if (el instanceof HTMLInputElement) {
    el.focus({ preventScroll: true })
    el.select()
    el.scrollIntoView?.({ block: 'center', behavior: 'instant' })
  }
}

function freePage(): number {
  const taken = new Set(rows.value.map((row) => parseInt(row.page, 10)))
  for (let page = here.value; page <= pageCount.value; page += 1) if (!taken.has(page)) return page
  for (let page = 1; page < here.value; page += 1) if (!taken.has(page)) return page
  return here.value
}

function addRange(): void {
  if (full.value) return
  const page = freePage()
  setRanges([...draftRanges(), { page_index: page - 1, style: 'decimal', prefix: '', first_number: 1 }])
  const row = rows.value.find((item) => item.page === String(page))
  if (row) void focusRow(row.key, 'page')
}

/** The valid rows as ranges; a row with an error is left out. */
function draftRanges(): PageLabelRange[] {
  const bad = errors.value
  return rangesOf(rows.value.filter((row) => !bad.has(row.key)))
}

function numberFromHere(): void {
  setRanges(numberFrom(draftRanges(), here.value - 1))
}

function labelThisPage(): void {
  const draft = draftRanges()
  const label = (pageLabels(draft, pageCount.value)[here.value - 1] ?? '').trim()
  setRanges(labelOnePage(draft, here.value - 1, label, pageCount.value))
  const row = rows.value.find((item) => item.page === String(here.value))
  if (row) void focusRow(row.key, 'prefix')
}

async function removeRow(key: number): Promise<void> {
  const index = rows.value.findIndex((row) => row.key === key)
  if (index < 0) return
  rows.value.splice(index, 1)
  const next = rows.value[index] ?? rows.value[index - 1]
  await nextTick()
  document.getElementById(next ? `page-labels-page-${next.key}` : 'page-labels-add-btn')?.focus()
}

function resetToPdf(): void {
  if (!state.value) return
  rows.value = rowsOf(state.value.native_ranges)
  fromPdf.value = true
}

function removeAll(): void {
  rows.value = []
  fromPdf.value = false
}

async function load(): Promise<void> {
  const target = work.value
  if (!target) return
  const mine = opening
  loading.value = true
  loadError.value = ''
  const read = beginPageLabelsRead()
  try {
    const next = await readPageLabels(target.id)
    publishPageLabels(next, read)
    if (mine !== opening) return
    show(next)
    if (next.page_count == null) loadError.value = t('pageLabels.notPdf')
  } catch (failure) {
    if (mine !== opening) return
    state.value = null
    loadError.value = requestFailureText(failure, () => t('pageLabels.needsConnection'))()
  } finally {
    if (mine === opening) loading.value = false
  }
}

async function onSave(): Promise<void> {
  const target = work.value
  const held = state.value
  const next = ranges.value
  if (busy.value || !target || !held || !next) return
  const sent = usesPdf.value ? null : next
  const mine = opening
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    const saved = await savePageLabels(target.id, {
      base_revision: held.revision,
      base_document_version: held.document_version,
      ranges: sent,
    })
    publishPageLabels(saved)
    workChanged(saved.work_id)
    if (mine === opening) {
      busy.value = false
      runtime().closeModals?.()
    }
  } catch (failure) {
    const refusal = failure instanceof PrksApiError ? failure : null
    if (!refusal || refusal.code === 'invalid_response' || refusal.status >= 500) {
      // The save may be stored: the readers and the cached Work need it after this dialog closed too.
      await afterUnansweredSave(target.id, held, sent, mine, requestFailureText(failure, REQUEST_FAILED)())
    } else if (mine !== opening) {
      return
    } else if (refusal.code === 'PAGE_LABELS_STALE') {
      await load()
      if (mine !== opening) return
      notice.value = STALE_NOTICE()
    } else {
      error.value = requestFailureText(refusal, REQUEST_FAILED)()
    }
  } finally {
    if (mine === opening) busy.value = false
  }
}

/** A save without a usable answer may be stored: what PRKS holds now decides what the editor says. */
async function afterUnansweredSave(
  workId: string,
  held: PageLabelsState,
  sent: PageLabelRange[] | null,
  mine: number,
  failure: string,
): Promise<void> {
  let now: PageLabelsState
  const read = beginPageLabelsRead()
  try {
    now = await readPageLabels(workId)
  } catch {
    if (mine === opening) error.value = t('pageLabels.noAnswer')
    return
  }
  const stored = now.document_version === held.document_version
    && (sent ? now.source === 'custom' && sameRanges(now.ranges, sent) : now.source !== 'custom')
  publishPageLabels(now, read)
  if (stored) workChanged(workId)
  if (mine !== opening) return
  if (stored) {
    busy.value = false
    runtime().closeModals?.()
  } else if (now.revision === held.revision && now.document_version === held.document_version) {
    error.value = t('pageLabels.notSaved', { message: failure })
  } else {
    show(now)
    notice.value = STALE_NOTICE()
  }
}

async function prepare(): Promise<void> {
  opening += 1
  work.value = pending?.work ?? null
  currentPage.value = pending?.pageNumber ?? 1
  pending = null
  state.value = null
  rows.value = []
  error.value = ''
  notice.value = ''
  busy.value = false
  await load()
}

function focusInitial(): void {
  const el = document.getElementById('page-labels-number-here-btn')
  if (el instanceof HTMLButtonElement) el.focus({ preventScroll: true })
}

function closed(): void {
  opening += 1
  loading.value = false
}

function openFor(target: { id: string, title?: string }, options?: PageLabelsOpening): void {
  pending = {
    work: { id: String(target.id), title: String(target.title || '') },
    pageNumber: Number.isInteger(options?.pageNumber) ? Number(options?.pageNumber) : 1,
  }
  runtime().openModal?.(MODAL_ID, options?.returnFocus === undefined ? undefined : { returnFocus: options.returnFocus })
}

onMounted(() => setPageLabelsOpener(openFor))
onBeforeUnmount(() => setPageLabelsOpener(null))

useDialogLifecycle({ opened: () => prepare(), focusInitial, closed })

defineExpose({ openFor, prepare })
</script>

<template>
  <div class="form-pane prks-page-labels">
    <I18nText tag="p" class="modal-helper" keypath="pageLabels.intro">
      <template #work><strong>{{ work?.title || t('pageLabels.thisPdf') }}</strong></template>
    </I18nText>

    <PrksInlineMessage v-if="loading" status>{{ t('pageLabels.reading') }}</PrksInlineMessage>
    <PrksInlineMessage v-if="loadError" tone="error" data-prks-role="page-labels-load-error">
      {{ loadError }}
      <PrksButton v-if="!state" variant="secondary" size="sm" @click="load">{{ t('pageLabels.tryAgain') }}</PrksButton>
    </PrksInlineMessage>
    <PrksInlineMessage v-if="notice" tone="warning" status>{{ notice }}</PrksInlineMessage>

    <template v-if="state && pageCount > 0">
      <p class="prks-page-labels__here" data-prks-role="page-labels-here">
        {{ t('pageLabels.here', { page: String(here), count: pageCount }) }}
        <I18nText v-if="labels" keypath="pageLabels.hereLabel">
          <template #label><strong>{{ hereLabel || t('pageLabels.none') }}</strong></template>
        </I18nText>
        <PrksButton
          v-if="currentRange?.rowKey != null"
          id="page-labels-edit-current"
          icon="pencil"
          variant="ghost"
          size="sm"
          :disabled="busy"
          @click="focusRow(currentRange.rowKey, 'page')"
        >{{ t('pageLabels.editRange') }}</PrksButton>
      </p>
      <div class="prks-page-labels__actions">
        <PrksButton id="page-labels-number-here-btn" icon="list-ordered" variant="secondary" size="sm" :disabled="busy" @click="numberFromHere">
          {{ t('pageLabels.numberFromHere') }}
        </PrksButton>
        <PrksButton id="page-labels-label-here-btn" icon="tag" variant="secondary" size="sm" :disabled="busy" @click="labelThisPage">
          {{ t('pageLabels.labelThisPage') }}
        </PrksButton>
        <PrksButton id="page-labels-add-btn" icon="plus" variant="secondary" size="sm" :disabled="busy || full" @click="addRange">
          {{ t('pageLabels.addRange') }}
        </PrksButton>
      </div>

      <p v-if="rows.length === 0" class="prks-page-labels__empty" data-prks-role="page-labels-empty">
        {{ t('pageLabels.noRanges') }}
      </p>
      <ol v-else class="prks-page-labels__ranges" data-prks-role="page-labels-ranges">
        <li
          v-for="row in rows"
          :key="row.key"
          class="prks-page-labels__range"
          :data-range-page="row.page"
          :aria-current="row.key === currentRange?.rowKey ? 'true' : undefined"
        >
          <div class="prks-page-labels__field">
            <label :for="`page-labels-page-${row.key}`">{{ t('pageLabels.fromPage') }}</label>
            <input
              :id="`page-labels-page-${row.key}`"
              v-model="row.page"
              type="text"
              inputmode="numeric"
              autocomplete="off"
              :readonly="busy"
              v-bind="fieldFeedback(row, 'page')"
            >
          </div>
          <div class="prks-page-labels__field">
            <label :for="`page-labels-prefix-${row.key}`">{{ row.style === 'none' ? t('pageLabels.text') : t('pageLabels.prefix') }}</label>
            <input
              :id="`page-labels-prefix-${row.key}`"
              v-model="row.prefix"
              type="text"
              autocomplete="off"
              spellcheck="false"
              v-bind="fieldFeedback(row, 'prefix')"
              :maxlength="MAX_PREFIX_CHARS"
              :readonly="busy"
            >
          </div>
          <div class="prks-page-labels__field">
            <label :for="`page-labels-first-${row.key}`">{{ t('pageLabels.startAt') }}</label>
            <input
              :id="`page-labels-first-${row.key}`"
              v-model="row.first"
              type="text"
              inputmode="numeric"
              autocomplete="off"
              :disabled="row.style === 'none'"
              :readonly="busy"
              v-bind="fieldFeedback(row, 'first')"
              class="prks-page-labels__first"
            >
          </div>
          <PrksChoiceGroup
            :id="`page-labels-style-${row.key}`"
            v-model="row.style"
            class="prks-page-labels__styles"
            :label="t('pageLabels.numbers')"
            :choices="STYLES"
            :label-for="style => STYLE_NAMES[style]"
            :disabled="busy"
            :short-label-for="shortStyle"
          />
          <PrksIconButton
            class="prks-page-labels__remove"
            variant="ghost"
            :disabled="busy"
            :title="t('pageLabels.removeRange', { page: String(row.page) })"
            :label="t('pageLabels.removeRange', { page: String(row.page) })"
            @click="removeRow(row.key)"
          >&times;</PrksIconButton>
          <p
            v-if="row.style !== 'none' && !errors.get(row.key)?.first"
            :id="`page-labels-hint-${row.key}`"
            class="prks-page-labels__start-hint meta-row"
          >{{ t('pageLabels.startHint', { max: String(MAX_FIRST_NUMBER) }) }}</p>
          <p
            v-for="(message, field) in errors.get(row.key)"
            :id="`page-labels-error-${row.key}-${field}`"
            :key="field"
            class="folder-field-error prks-page-labels__row-error"
            role="alert"
          >{{ message }}</p>
        </li>
      </ol>

      <section class="prks-page-labels__preview" aria-labelledby="page-labels-preview-title">
        <h4 id="page-labels-preview-title">{{ t('pageLabels.preview') }}</h4>
        <PrksButton v-if="errors.size" variant="secondary" icon="arrowUp" :disabled="busy" @click="focusFirstError">
          {{ t('pageLabels.firstError') }}
        </PrksButton>
        <p v-else-if="!ranges" class="prks-page-labels__empty">{{ t('pageLabels.fixRanges') }}</p>
        <ul v-else data-prks-role="page-labels-preview">
          <li v-for="summary in summaries" :key="summary.from">
            <PrksButton
              v-if="summary.rowKey != null"
              variant="ghost"
              size="sm"
              icon="pencil"
              :aria-label="t('pageLabels.editSummary', { summary: summaryText(summary) })"
              :disabled="busy"
              @click="focusRow(summary.rowKey, 'page')"
            >{{ summaryText(summary) }}</PrksButton>
            <span v-else>{{ summaryText(summary) }}</span>
          </li>
        </ul>
        <PrksInlineMessage v-if="duplicates.length" tone="warning" data-prks-role="page-labels-duplicates">
          {{ t('pageLabels.duplicates') }}
          <span v-for="entry in duplicates.slice(0, 5)" :key="entry.label" class="prks-page-labels__duplicate">
            {{ duplicateText(entry) }}
          </span>
        </PrksInlineMessage>
      </section>

      <div class="prks-page-labels__reset">
        <PrksButton
          v-if="canUsePdf"
          id="page-labels-reset-btn"
          variant="secondary"
          size="sm"
          :disabled="busy || usesPdf"
          @click="resetToPdf"
        >{{ t('pageLabels.usePdf') }}</PrksButton>
        <PrksButton
          id="page-labels-clear-btn"
          variant="secondary"
          size="sm"
          :disabled="busy || (rows.length === 0 && !fromPdf)"
          @click="removeAll"
        >{{ t('pageLabels.removeAll') }}</PrksButton>
      </div>

      <p class="prks-page-labels__detail" data-prks-role="page-labels-write">
        {{ t('pageLabels.writeNote') }}
      </p>
      <PrksInlineMessage v-if="!state.pdf_current" data-prks-role="page-labels-pending">
        {{ t('pageLabels.pending') }}
      </PrksInlineMessage>

      <p v-if="tooMany" class="folder-field-error" role="alert" data-prks-role="page-labels-too-many">
        {{ t('pageLabels.tooMany', { max: MAX_RANGES }) }}
      </p>
      <p id="page-labels-error" class="folder-field-error" :class="{ hidden: !error }" role="alert">{{ error }}</p>
      <PrksButton
        id="page-labels-save-btn"
        variant="primary"
        :busy="busy"
        :busy-label="t('common.status.saving')"
        :disabled="!ranges"
        @click="onSave"
      >{{ t('pageLabels.save') }}</PrksButton>
    </template>
  </div>
</template>
