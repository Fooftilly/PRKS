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
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { useDialogLifecycle } from '../../modal/dialogs'
import { PrksApiError, PRKS_API_FALLBACK_ERROR } from '../../api/http'
import { readPageLabels, savePageLabels, type PageLabelsState } from '../../api/page-labels'
import {
  MAX_FIRST_NUMBER,
  MAX_PREFIX_CHARS,
  MAX_RANGES,
  STYLE_NAMES,
  duplicateLabels,
  labelOnePage,
  numberFrom,
  pageLabels,
  rangeSummaries,
  rangesOf,
  rowErrors,
  rowsOf,
  sameRanges,
  type PageLabelRange,
  type PageLabelStyle,
  type RangeRow,
} from './model'
import { beginPageLabelsRead, publishPageLabels, setPageLabelsOpener, type PageLabelsOpening } from './session'

const MODAL_ID = 'page-labels-modal'
const STALE_NOTICE = 'The page numbering changed in another window. This is the current numbering. Make your change again.'
const STYLE_ORDER: PageLabelStyle[] = ['decimal', 'roman_lower', 'roman_upper', 'alpha_lower', 'alpha_upper', 'none']

interface EditorWindow {
  closeModals?: () => void
  openModal?: (id: string, options?: { returnFocus?: HTMLElement | null }) => void
  prksOfflineMarkEntityChanged?: (kind: 'work', id: string, options: { refill: boolean }) => unknown
  prksMarkWorkBrowseDisplayChanged?: () => void
  prksMarkFoldersDomainChanged?: () => void
  prksMarkPeopleDomainChanged?: () => void
  prksMarkPersonGroupsDomainChanged?: () => void
}

function runtime(): EditorWindow {
  return window as unknown as EditorWindow
}

/** A stored save rewrites the managed PDF: the caches that show the Work or its file size read again. */
function workChanged(workId: string): void {
  const w = runtime()
  w.prksOfflineMarkEntityChanged?.('work', workId, { refill: true })
  w.prksMarkWorkBrowseDisplayChanged?.()
  w.prksMarkFoldersDomainChanged?.()
  w.prksMarkPeopleDomainChanged?.()
  w.prksMarkPersonGroupsDomainChanged?.()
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
const summaries = computed(() => (ranges.value ? rangeSummaries(ranges.value, pageCount.value) : []))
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
  return from === to ? `PDF page ${from}` : `PDF pages ${from} to ${to}`
}

function summaryText(summary: { from: number, to: number, first: string, last: string }): string {
  const where = span(summary.from, summary.to)
  if (!summary.first.trim() && !summary.last.trim()) return `${where}: no label`
  if (summary.from === summary.to || summary.first === summary.last) return `${where}: ${summary.first}`
  return `${where}: ${summary.first} to ${summary.last}`
}

function duplicateText(entry: { label: string, pages: number[] }): string {
  const shown = entry.pages.slice(0, 6).join(', ')
  return `${entry.label}: PDF pages ${shown}${entry.pages.length > 6 ? ', …' : ''}`
}

async function focusRow(key: number, field: 'page' | 'prefix'): Promise<void> {
  await nextTick()
  const el = document.getElementById(`page-labels-${field}-${key}`)
  if (el instanceof HTMLInputElement) {
    el.focus({ preventScroll: true })
    el.select()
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

function removeRow(key: number): void {
  rows.value = rows.value.filter((row) => row.key !== key)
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
    if (next.page_count == null) loadError.value = 'PRKS cannot read this file as a PDF.'
  } catch (failure) {
    if (mine !== opening) return
    state.value = null
    loadError.value = failure instanceof PrksApiError
      ? failure.message
      : 'Page numbering needs a connection to PRKS.'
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
      await afterUnansweredSave(target.id, held, sent, mine, refusal?.message ?? PRKS_API_FALLBACK_ERROR)
    } else if (mine !== opening) {
      return
    } else if (refusal.code === 'PAGE_LABELS_STALE') {
      await load()
      if (mine !== opening) return
      notice.value = STALE_NOTICE
    } else {
      error.value = refusal.message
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
    if (mine === opening) error.value = 'PRKS did not answer. Open the page numbering again to see what is saved.'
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
    error.value = `${failure} Nothing was saved.`
  } else {
    show(now)
    notice.value = STALE_NOTICE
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
    <p class="modal-helper">
      Give the pages of <strong>{{ work?.title || 'this PDF' }}</strong> the numbers printed on them. A range
      starts on a PDF page and numbers every page up to the next range. Page order does not change.
    </p>

    <PrksInlineMessage v-if="loading" status>Reading the page numbering…</PrksInlineMessage>
    <PrksInlineMessage v-if="loadError" tone="error" data-prks-role="page-labels-load-error">
      {{ loadError }}
      <PrksButton v-if="!state" variant="secondary" size="sm" @click="load">Try again</PrksButton>
    </PrksInlineMessage>
    <PrksInlineMessage v-if="notice" tone="warning" status>{{ notice }}</PrksInlineMessage>

    <template v-if="state && pageCount > 0">
      <p class="prks-page-labels__here" data-prks-role="page-labels-here">
        You are on PDF page {{ here }} of {{ pageCount }}.
        <template v-if="labels">Its label: <strong>{{ hereLabel || 'none' }}</strong>.</template>
      </p>
      <div class="prks-page-labels__actions">
        <PrksButton id="page-labels-number-here-btn" variant="secondary" size="sm" :disabled="busy" @click="numberFromHere">
          Number from this page
        </PrksButton>
        <PrksButton id="page-labels-label-here-btn" variant="secondary" size="sm" :disabled="busy" @click="labelThisPage">
          Label only this page
        </PrksButton>
        <PrksButton id="page-labels-add-btn" variant="secondary" size="sm" :disabled="busy || full" @click="addRange">
          Add range
        </PrksButton>
      </div>

      <p v-if="rows.length === 0" class="prks-page-labels__empty" data-prks-role="page-labels-empty">
        No ranges. The reader shows PDF page numbers.
      </p>
      <ol v-else class="prks-page-labels__ranges" data-prks-role="page-labels-ranges">
        <li v-for="row in rows" :key="row.key" class="prks-page-labels__range" :data-range-page="row.page">
          <div class="prks-page-labels__field">
            <label :for="`page-labels-page-${row.key}`">From PDF page</label>
            <input
              :id="`page-labels-page-${row.key}`"
              v-model="row.page"
              type="text"
              inputmode="numeric"
              autocomplete="off"
              :readonly="busy"
              :aria-invalid="errors.has(row.key) ? 'true' : undefined"
              :aria-describedby="errors.has(row.key) ? `page-labels-error-${row.key}` : undefined"
            >
          </div>
          <div class="prks-page-labels__field">
            <label :for="`page-labels-style-${row.key}`">Numbers</label>
            <select :id="`page-labels-style-${row.key}`" v-model="row.style" :disabled="busy">
              <option v-for="style in STYLE_ORDER" :key="style" :value="style">{{ STYLE_NAMES[style] }}</option>
            </select>
          </div>
          <div class="prks-page-labels__field">
            <label :for="`page-labels-prefix-${row.key}`">{{ row.style === 'none' ? 'Text' : 'Prefix' }}</label>
            <input
              :id="`page-labels-prefix-${row.key}`"
              v-model="row.prefix"
              type="text"
              autocomplete="off"
              spellcheck="false"
              :maxlength="MAX_PREFIX_CHARS"
              :readonly="busy"
            >
          </div>
          <div class="prks-page-labels__field">
            <label :for="`page-labels-first-${row.key}`">Start at</label>
            <input
              :id="`page-labels-first-${row.key}`"
              v-model="row.first"
              type="text"
              inputmode="numeric"
              autocomplete="off"
              :disabled="row.style === 'none'"
              :readonly="busy"
              :title="`A number from 1 to ${MAX_FIRST_NUMBER}`"
            >
          </div>
          <PrksButton
            class="prks-page-labels__remove"
            variant="secondary"
            size="sm"
            :disabled="busy"
            :aria-label="`Remove the range from PDF page ${row.page}`"
            @click="removeRow(row.key)"
          >Remove</PrksButton>
          <p
            v-if="errors.has(row.key)"
            :id="`page-labels-error-${row.key}`"
            class="folder-field-error prks-page-labels__row-error"
            role="alert"
          >{{ errors.get(row.key) }}</p>
        </li>
      </ol>

      <section class="prks-page-labels__preview" aria-labelledby="page-labels-preview-title">
        <h4 id="page-labels-preview-title">Preview</h4>
        <p v-if="!ranges" class="prks-page-labels__empty">Correct the ranges to see the labels.</p>
        <ul v-else data-prks-role="page-labels-preview">
          <li v-for="summary in summaries" :key="summary.from">{{ summaryText(summary) }}</li>
        </ul>
        <PrksInlineMessage v-if="duplicates.length" tone="warning" data-prks-role="page-labels-duplicates">
          Some labels are on more than one page. The reader asks which page you mean.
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
        >Use the labels of the uploaded PDF</PrksButton>
        <PrksButton
          id="page-labels-clear-btn"
          variant="secondary"
          size="sm"
          :disabled="busy || (rows.length === 0 && !fromPdf)"
          @click="removeAll"
        >Remove all ranges</PrksButton>
      </div>

      <p class="prks-page-labels__detail" data-prks-role="page-labels-write">
        PRKS writes the saved labels into the PDF file, so other PDF readers show the same page numbers.
        The uploaded file stays unchanged.
      </p>
      <PrksInlineMessage v-if="!state.pdf_current" data-prks-role="page-labels-pending">
        PRKS is still updating the page labels in the PDF file.
      </PrksInlineMessage>

      <p v-if="tooMany" class="folder-field-error" role="alert" data-prks-role="page-labels-too-many">
        A PDF has at most {{ MAX_RANGES }} ranges. Remove a range.
      </p>
      <p id="page-labels-error" class="folder-field-error" :class="{ hidden: !error }" role="alert">{{ error }}</p>
      <PrksButton
        id="page-labels-save-btn"
        variant="primary"
        :busy="busy"
        busy-label="Saving…"
        :disabled="!ranges"
        @click="onSave"
      >Save page numbering</PrksButton>
    </template>
  </div>
</template>
