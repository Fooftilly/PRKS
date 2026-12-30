<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { CITATION_EXPORT_MAX, fetchAnnotatedItems } from '../../api/citations'
import { requestFailureText } from '../../api/failure-text'
import { PrksApiError } from '../../api/http'
import { newDomId } from '../../components/dom-id'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { NO_TEXT, t, type LiveText, type PlainMessageKey } from '../../i18n'
import { useDialogLifecycle } from '../../modal/dialogs'
import { loadCitationResources, type CitationResources } from '../citations/engine'
import { copyRichText, incompleteItems } from '../citations/export'
import { inCurrentStyle } from '../citations/format'
import { CITATION_STYLES, effectiveCitationStyle, importedStyles, libraryCitationStyle, loadImportedStyles } from '../citations/styles'
import { DOCUMENT_FORMATS, saveDocument, type DocumentFormat } from '../note-export/save'
import BibliographyPreview from './BibliographyPreview.vue'
import { BIBLIOGRAPHY_ORDERS, buildBibliography, clipboardOf, withoutSummary, type BibliographyFiles, type BibliographyOrder } from './model'
import { bibliographyRequest } from './opening'

const ORDER_LABEL = {
  author: 'citations.annotated.order.author', year: 'citations.annotated.order.year',
  title: 'citations.annotated.order.title', list: 'citations.annotated.order.list',
} as const satisfies Record<BibliographyOrder, PlainMessageKey>
const FORMAT_LABEL = {
  docx: 'work.notes.export.docx', odt: 'work.notes.export.odt', md: 'work.notes.export.md',
} as const satisfies Record<DocumentFormat, PlainMessageKey>
const GAP_LABEL = {
  author: 'work.notes.export.author', year: 'work.notes.export.year', title: 'work.notes.export.titleField',
} as const satisfies Record<'author' | 'year' | 'title', PlainMessageKey>

const id = newDomId()
const first = ref<HTMLInputElement | null>(null)
const title = ref('')
const summary = ref(true)
const abstract = ref(false)
const tags = ref(false)
const headings = ref(true)
const order = ref<BibliographyOrder>('author')
const chosenStyle = ref('')
const format = ref<DocumentFormat>('docx')
const files = shallowRef<BibliographyFiles | null>(null)
const missing = ref(0)
/** What citeproc needs, and the style it is for. */
const resources = shallowRef<{ style: string, read: CitationResources } | null>(null)
const loading = ref(false)
const styling = ref(false)
const problem = shallowRef<LiveText>(NO_TEXT)
const done = shallowRef<LiveText>(NO_TEXT)
let running: AbortController | null = null
let restyling: AbortController | null = null

const styles = computed(() => [...CITATION_STYLES, ...importedStyles.value])
const style = computed({
  get: () => effectiveCitationStyle(chosenStyle.value),
  set: (value: string) => { chosenStyle.value = value },
})
const parts = computed(() => bibliographyRequest.value?.parts ?? [])
const hasHeadings = computed(() => parts.value.some(({ heading }) => heading))
const count = computed(() => files.value?.items.size ?? 0)
const unwritten = computed(() => (files.value ? withoutSummary(files.value) : []))
const gaps = computed(() => (files.value ? incompleteItems([...files.value.items.values()]) : []))
const document_ = computed(() => (files.value?.items.size && resources.value?.style === style.value ? buildBibliography(parts.value, files.value, {
  title: title.value, summary: summary.value, abstract: abstract.value, tags: tags.value,
  headings: headings.value && hasHeadings.value, order: order.value,
}, resources.value.read) : null))

function failed(error: unknown): LiveText {
  return error instanceof PrksApiError || error instanceof TypeError
    ? requestFailureText(error, () => t('citations.annotated.offline')) : () => t('citations.annotated.failed')
}

function stop(): void {
  running?.abort()
  running = null
  loading.value = false
}

async function readStyle(): Promise<void> {
  restyling?.abort()
  restyling = null
  styling.value = false
  if (resources.value?.style === style.value) return
  const own = restyling = new AbortController()
  styling.value = true
  try {
    const read = await inCurrentStyle(() => style.value, async (wanted) => ({ style: wanted, read: await loadCitationResources(wanted) }))
    if (!own.signal.aborted) resources.value = read
  } catch (error) {
    if (!own.signal.aborted) problem.value = failed(error)
  } finally {
    if (restyling === own) {
      restyling = null
      styling.value = false
    }
  }
}

async function load(): Promise<void> {
  stop()
  const own = running = new AbortController()
  loading.value = true
  problem.value = done.value = NO_TEXT
  try {
    const ids = [...new Set(parts.value.flatMap(({ workIds }) => workIds))]
    if (ids.length > CITATION_EXPORT_MAX) {
      problem.value = () => t('citations.annotated.tooMany', { max: CITATION_EXPORT_MAX })
      return
    }
    await loadImportedStyles().catch(() => { /* The styles of PRKS are still there. */ })
    const [read] = await Promise.all([fetchAnnotatedItems(ids, own.signal), readStyle()])
    own.signal.throwIfAborted()
    files.value = { items: new Map(read.items.map((item) => [item.id, item])), tags: read.tags }
    missing.value = read.missing.length
  } catch (error) {
    if (!own.signal.aborted) problem.value = failed(error)
  } finally {
    if (running === own) stop()
  }
}

async function restyle(): Promise<void> {
  if (!files.value && !loading.value) return load()
  problem.value = done.value = NO_TEXT
  await readStyle()
}

async function copy(): Promise<void> {
  if (!document_.value) return
  problem.value = done.value = NO_TEXT
  const { html, text } = clipboardOf(document_.value)
  try {
    const formatted = await copyRichText(html, text)
    done.value = () => t(formatted ? 'citations.annotated.copied' : 'citations.annotated.copiedPlain')
  } catch {
    problem.value = () => t('common.status.copyFailed')
  }
}

function save(): void {
  if (!document_.value) return
  problem.value = done.value = NO_TEXT
  try {
    saveDocument(document_.value, format.value, title.value.trim() || t('citations.annotated.title'))
    done.value = () => t('citations.annotated.saved')
  } catch {
    problem.value = () => t('citations.annotated.failed')
  }
}

watch(style, () => { void restyle() })
watch([title, summary, abstract, tags, headings, order], () => { done.value = NO_TEXT })

useDialogLifecycle({
  opened: () => {
    title.value = bibliographyRequest.value?.title ?? t('citations.annotated.title')
    summary.value = headings.value = true
    abstract.value = tags.value = false
    order.value = 'author'
    chosenStyle.value = libraryCitationStyle()
    files.value = null
    missing.value = 0
    void load()
  },
  focusInitial: () => first.value?.focus({ preventScroll: true }),
  closed: () => {
    stop()
    restyling?.abort()
  },
})
</script>

<template>
  <form class="annotated" @submit.prevent="save">
    <div class="annotated__choices">
      <fieldset class="annotated__group">
        <legend>{{ t('citations.annotated.withEach') }}</legend>
        <label><input ref="first" v-model="summary" type="checkbox"><span>{{ t('fieldLabel.work.mySummary') }}</span></label>
        <label><input v-model="abstract" type="checkbox"><span>{{ t('fieldLabel.work.abstract') }}</span></label>
        <label><input v-model="tags" type="checkbox"><span>{{ t('work.panel.tags') }}</span></label>
      </fieldset>
      <label v-if="hasHeadings" class="annotated__check">
        <input v-model="headings" type="checkbox"><span>{{ t('citations.annotated.headings') }}</span>
      </label>
      <PrksField :for-id="`${id}-title`" :label="t('citations.annotated.documentTitle')">
        <input :id="`${id}-title`" v-model="title" class="prks-input" type="text" autocomplete="off">
      </PrksField>
      <PrksField :for-id="`${id}-order`" :label="t('citations.annotated.orderLabel')">
        <select :id="`${id}-order`" v-model="order" class="prks-input">
          <option v-for="one in BIBLIOGRAPHY_ORDERS" :key="one" :value="one">{{ t(ORDER_LABEL[one]) }}</option>
        </select>
      </PrksField>
      <PrksField :for-id="`${id}-style`" :label="t('work.notes.export.style')">
        <select :id="`${id}-style`" v-model="style" class="prks-input">
          <option v-for="one in styles" :key="one.id" :value="one.id">{{ one.label }}</option>
        </select>
      </PrksField>
      <div v-if="summary && unwritten.length" class="annotated__warning" data-annotated-without>
        <PrksInlineMessage tone="warning">{{ t('citations.annotated.without', { count: unwritten.length, total: count }) }}</PrksInlineMessage>
        <ul class="annotated__files">
          <li v-for="item in unwritten" :key="item.id">
            <a :href="`#/works/${encodeURIComponent(item.id)}`" :title="t('citations.annotated.write')">{{ item.title || t('common.untitled') }}</a>
          </li>
        </ul>
      </div>
      <div v-if="gaps.length" class="annotated__warning">
        <PrksInlineMessage tone="warning">{{ t('work.notes.export.incomplete') }}</PrksInlineMessage>
        <ul class="annotated__files">
          <li v-for="file in gaps" :key="file.id">
            {{ t('work.notes.export.gap', { title: file.title || t('common.untitled'), missing: file.missing.map((gap) => t(GAP_LABEL[gap])).join(', ') }) }}
          </li>
        </ul>
      </div>
      <PrksInlineMessage v-if="missing" tone="warning">{{ t('bulk.cite.missing', { count: missing }) }}</PrksInlineMessage>
    </div>
    <div class="annotated__paper" tabindex="0" role="region" :aria-label="t('citations.annotated.preview')" :aria-busy="loading || styling">
      <PrksInlineMessage v-if="loading || styling" status>{{ t('citations.formatting') }}</PrksInlineMessage>
      <BibliographyPreview v-else-if="document_" :document="document_" />
      <PrksInlineMessage v-else-if="files && !count">{{ t('citations.annotated.empty') }}</PrksInlineMessage>
    </div>
    <div class="annotated__foot">
      <PrksInlineMessage v-if="problem()" tone="error" status>{{ problem() }}</PrksInlineMessage>
      <PrksInlineMessage v-if="done()" status>{{ done() }}</PrksInlineMessage>
      <div class="annotated__actions">
        <PrksButton v-if="problem() && !document_" icon="rotate-ccw" data-annotated-retry @click="load">{{ t('common.action.retry') }}</PrksButton>
        <PrksButton icon="copy" data-annotated-copy :disabled="!document_" @click="copy">{{ t('citations.annotated.copy') }}</PrksButton>
        <select v-model="format" class="prks-input annotated__format" :aria-label="t('work.notes.export.format')">
          <option v-for="one in DOCUMENT_FORMATS" :key="one" :value="one">{{ t(FORMAT_LABEL[one]) }}</option>
        </select>
        <PrksButton type="submit" variant="primary" icon="download" :disabled="!document_">{{ t('citations.annotated.save') }}</PrksButton>
      </div>
    </div>
  </form>
</template>

<style scoped>
.annotated {
  display: grid;
  grid-template-columns: minmax(15rem, 20rem) minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr) auto;
  gap: var(--space-md) var(--space-lg);
  height: min(44rem, 76dvh);
}
.annotated__choices { display: grid; align-content: start; gap: var(--space-md); min-width: 0; overflow-y: auto; padding: 2px; }
.annotated__group { min-width: 0; margin: 0; padding: 0; border: 0; }
.annotated__group legend { padding: 0; font-size: var(--text-md); font-weight: var(--weight-semibold); }
.annotated__group label, .annotated__check {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  min-height: var(--control-height-md);
  cursor: pointer;
}
.annotated input[type='checkbox'] { flex: none; width: auto; margin: 0; }
.annotated select { width: 100%; }
.annotated__warning { padding: var(--space-sm); border: 1px solid var(--warning); background: var(--warning-soft); color: var(--text-warning); }
.annotated__warning a { color: inherit; }
.annotated__files { max-height: 10rem; margin: var(--space-xs) 0 0; padding-inline-start: calc(2 * var(--space-md)); overflow-y: auto; overflow-wrap: anywhere; }
.annotated__paper {
  min-width: 0;
  padding: var(--space-lg);
  overflow-y: auto;
  border: 1px solid var(--border);
  background: var(--surface);
}
.annotated__paper:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
.annotated__foot { grid-column: 1 / -1; display: grid; gap: var(--space-sm); }
.annotated__actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-sm); }
.annotated__actions .annotated__format { width: auto; }
@media (max-width: 900px), (any-pointer: coarse) {
  .annotated__group label, .annotated__check, .annotated :deep(.prks-btn), .annotated select, .annotated input[type='text'] { min-height: 44px; }
}
@media (max-width: 700px) {
  .annotated { grid-template-columns: minmax(0, 1fr); grid-template-rows: none; height: auto; }
  .annotated__choices, .annotated__paper { overflow: visible; }
  .annotated__paper { padding: var(--space-md); }
}
</style>
