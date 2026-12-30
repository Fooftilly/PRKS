<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import { requestFailureText } from '../../api/failure-text'
import { PrksApiError } from '../../api/http'
import { fetchOriginalPdf, fetchPdfCopy, fetchPdfDetails, type DownloadedFile, type PdfDetails } from '../../api/pdf-download'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { NO_TEXT, t, type LiveText, type PlainMessageKey } from '../../i18n'
import { useDialogLifecycle } from '../../modal/dialogs'
import { downloadFile } from '../citations/export'
import { pdfDownloadWork } from './opening'

const REFUSED: Readonly<Record<string, PlainMessageKey>> = {
  PDF_COPY_SIGNED: 'pdfDownload.signed',
  PDF_COPY_PROTECTED: 'pdfDownload.protected',
  PDF_COPY_UNREADABLE: 'pdfDownload.unreadable',
}
/** An open reader writes a new highlight into the file within a few seconds. */
const BEHIND_AGAIN_MS = 3000

const first = ref<HTMLElement | null>(null)
const details = shallowRef<PdfDetails | null>(null)
const tags = ref(false)
const refused = shallowRef<PlainMessageKey | null>(null)
const making = ref(false)
const problem = shallowRef<LiveText>(NO_TEXT)
let reading: AbortController | null = null
let running: AbortController | null = null
let again: number | undefined

const rows = computed((): { label: string, value: string }[] => {
  const work = details.value
  if (!work) return []
  return [
    { label: t('fieldLabel.work.title'), value: work.title },
    { label: t('pdfDownload.authors'), value: work.authors },
    { label: t('pdfDownload.date'), value: work.date },
    { label: t('fieldLabel.work.journal'), value: work.journal },
    { label: t('fieldLabel.work.volume'), value: work.volume },
    { label: t('fieldLabel.work.issue'), value: work.issue },
    { label: t('fieldLabel.work.pages'), value: work.pages },
    { label: t('fieldLabel.work.publisher'), value: work.publisher },
    { label: t('fieldLabel.work.doi'), value: work.doi },
    { label: t('fieldLabel.work.abstract'), value: work.abstract && t('pdfDownload.abstractSet') },
  ].filter(({ value }) => value)
})

function failed(error: unknown): LiveText {
  return requestFailureText(error, () => t('pdfDownload.offline'))
}

/** The server does not know of highlights that still wait in this browser. */
async function readDetails(workId: string, signal: AbortSignal): Promise<PdfDetails> {
  const [found, queue] = await Promise.all([fetchPdfDetails(workId, signal), window.prksDurableOperationsOrNone?.()])
  const waits = (queue as { operation: string, entity_id?: string, status?: string }[] | undefined ?? []).some((op) =>
    op.entity_id === workId && op.operation.endsWith('_PDF_ANNOTATION') && op.status !== 'acknowledged')
  return { ...found, highlightsBehind: found.highlightsBehind || waits }
}

function show(found: PdfDetails): void {
  details.value = found
  window.clearTimeout(again)
  if (found.highlightsBehind) again = window.setTimeout(() => { void read() }, BEHIND_AGAIN_MS)
}

async function read(): Promise<void> {
  reading?.abort()
  const own = reading = new AbortController()
  problem.value = NO_TEXT
  try {
    const found = await readDetails(pdfDownloadWork.value, own.signal)
    if (!own.signal.aborted) show(found)
  } catch (error) {
    if (!own.signal.aborted) problem.value = failed(error)
  }
}

async function save(make: (signal: AbortSignal) => Promise<DownloadedFile | null>): Promise<void> {
  if (making.value) return
  const own = running = new AbortController()
  making.value = true
  problem.value = NO_TEXT
  try {
    const file = await make(own.signal)
    if (!file || own.signal.aborted) return
    downloadFile(file.name || 'document.pdf', file.blob, 'application/pdf')
    window.closeModals?.()
  } catch (error) {
    if (own.signal.aborted) return
    const reason = error instanceof PrksApiError && error.code ? REFUSED[error.code] : undefined
    if (reason) refused.value = reason
    else problem.value = failed(error)
  } finally {
    if (running === own) making.value = false
  }
}

/** Highlights drawn while the window was open are missing only when the user has read so. */
async function copy(workId: string, signal: AbortSignal): Promise<DownloadedFile | null> {
  if (!details.value?.highlightsBehind) {
    const found = await readDetails(workId, signal)
    if (signal.aborted) return null
    show(found)
    if (found.highlightsBehind) return null
  }
  return fetchPdfCopy(workId, { tags: tags.value, signal })
}

function submit(): void {
  const workId = pdfDownloadWork.value
  void save(refused.value
    ? (signal) => fetchOriginalPdf(workId, signal)
    : (signal) => copy(workId, signal))
}

function stop(): void {
  reading?.abort()
  running?.abort()
  window.clearTimeout(again)
  making.value = false
}

useDialogLifecycle({
  opened: () => {
    stop()
    details.value = refused.value = null
    tags.value = false
    void read()
  },
  focusInitial: () => first.value?.focus({ preventScroll: true }),
  closed: stop,
})
</script>

<template>
  <form class="pdf-download" @submit.prevent="submit">
    <div ref="first" class="pdf-download__about" tabindex="-1">
      <template v-if="refused">
        <p role="status">{{ t(refused) }}</p>
        <p>{{ t('pdfDownload.originalOffer') }}</p>
      </template>
      <template v-else>
        <p>{{ t('pdfDownload.intro') }}</p>
        <dl v-if="rows.length" class="pdf-download__details">
          <div v-for="row in rows" :key="row.label">
            <dt>{{ row.label }}</dt>
            <dd>{{ row.value }}</dd>
          </div>
        </dl>
        <PrksInlineMessage v-else-if="!problem()" status>{{ t('pdfDownload.reading') }}</PrksInlineMessage>
        <p class="pdf-download__hint">{{ t('pdfDownload.keeps') }} {{ t('pdfDownload.private') }}</p>
        <label v-if="details?.tags.length" class="pdf-download__tags">
          <input v-model="tags" type="checkbox" data-pdf-download-tags>
          <span>{{ t('pdfDownload.tags') }}<small>{{ details.tags.join(', ') }}</small></span>
        </label>
        <PrksInlineMessage v-if="details?.highlightsBehind" tone="warning" status>{{ t('pdfDownload.behind') }}</PrksInlineMessage>
      </template>
    </div>
    <PrksInlineMessage v-if="problem()" tone="error" status>{{ problem() }}</PrksInlineMessage>
    <div class="pdf-download__actions">
      <PrksInlineMessage v-if="making" status>{{ t('pdfDownload.making') }}</PrksInlineMessage>
      <PrksButton v-if="problem() && !details" icon="rotate-ccw" @click="read">{{ t('common.action.retry') }}</PrksButton>
      <PrksButton type="submit" variant="primary" icon="download" :disabled="making || (!details && !refused)">
        {{ t(refused ? 'pdfDownload.original' : details?.highlightsBehind ? 'pdfDownload.without' : 'pdfDownload.download') }}
      </PrksButton>
    </div>
  </form>
</template>

<style scoped>
.pdf-download, .pdf-download__about { display: grid; gap: var(--space-md); min-width: 0; }
.pdf-download__about:focus { outline: none; }
.pdf-download p { margin: 0; }
.pdf-download__details { display: grid; gap: var(--space-xs); margin: 0; padding: var(--space-sm) var(--space-md); border: 1px solid var(--border); }
.pdf-download__details > div { display: grid; grid-template-columns: 7rem minmax(0, 1fr); gap: var(--space-sm); }
.pdf-download__details dt { color: var(--text-secondary); }
.pdf-download__details dd { margin: 0; overflow-wrap: anywhere; }
.pdf-download__hint { color: var(--text-secondary); font-size: var(--text-sm); }
.pdf-download__tags { display: flex; align-items: flex-start; gap: var(--space-sm); min-height: var(--control-height-md); cursor: pointer; }
.pdf-download__tags input { flex: none; width: auto; margin: 0.25em 0 0; }
.pdf-download__tags small { display: block; color: var(--text-secondary); font-size: var(--text-sm); overflow-wrap: anywhere; }
.pdf-download__actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: var(--space-sm); }
@media (max-width: 900px), (any-pointer: coarse) {
  .pdf-download__tags, .pdf-download :deep(.prks-btn) { min-height: 44px; }
}
</style>
