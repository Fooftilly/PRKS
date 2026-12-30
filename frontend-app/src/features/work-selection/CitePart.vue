<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from 'vue'
import { t, type PlainMessageKey } from '../../i18n'
import PrksButton from '../../components/PrksButton.vue'
import {
  CitationExportError, exportCitations, incompleteCitations,
  type CitationExportKind, type CitationExportResult, type IncompleteCitation,
} from '../citations/export'
import { openAnnotatedBibliography } from '../annotated-bibliography/opening'
import { citationStyleLabel, libraryCitationStyle } from '../citations/styles'
import { filesText, targetIds, type SheetPart } from './selection'

const ACTIONS: readonly { readonly kind: CitationExportKind; readonly label: PlainMessageKey }[] = [
  { kind: 'formatted', label: 'bulk.cite.formatted' },
  { kind: 'bibtex', label: 'bulk.cite.bibtex' },
  { kind: 'bib-file', label: 'bulk.cite.bibFile' },
  { kind: 'csl-json-file', label: 'bulk.cite.cslJsonFile' },
]
const WITHOUT = {
  author: 'bulk.cite.without.author',
  year: 'bulk.cite.without.year',
  title: 'bulk.cite.without.title',
} as const

const style = ref(citationStyleLabel(libraryCitationStyle()))
const running = ref<CitationExportKind | null>(null)
const done = ref('')
const problem = ref('')
const checked = shallowRef<readonly IncompleteCitation[]>([])
// A refresh of the page can take a file out of the selection while this window is open.
const incomplete = computed(() => checked.value.filter(({ id }) => targetIds().includes(id)))

// The check needs the server. When it fails, the export itself says so.
onMounted(async () => { checked.value = await incompleteCitations([...targetIds()]).catch(() => []) })

function doneText(kind: CitationExportKind, { cited, missing }: CitationExportResult): string {
  const files = filesText(cited)
  const text = kind === 'bib-file' || kind === 'csl-json-file' ? t('bulk.cite.downloaded', { files })
    : t(kind === 'bibtex' ? 'bulk.cite.copiedBibtex' : 'bulk.cite.copiedBibliography', { files })
  return missing ? `${text} ${t('bulk.cite.missing', { count: missing })}` : text
}

async function run(kind: CitationExportKind): Promise<void> {
  if (running.value) return
  done.value = ''
  problem.value = ''
  running.value = kind
  try {
    done.value = doneText(kind, await exportCitations([...targetIds()], kind))
    // The export may have found that the shown style is gone.
    style.value = citationStyleLabel(libraryCitationStyle())
  } catch (error) {
    problem.value = error instanceof CitationExportError && error.message ? error.message : t('bulk.cite.failed')
  } finally {
    running.value = null
  }
}

function annotate(): void {
  const workIds = [...targetIds()]
  window.prksWorkSelectionCloseSheet?.()
  openAnnotatedBibliography({ parts: [{ workIds }] })
}

defineExpose<SheetPart>({
  ready: false,
  get confirm() { return done.value },
  get problem() { return problem.value },
  get busy() { return !!running.value },
})
</script>

<template>
  <div class="prks-bulk-cite-actions">
    <PrksButton
      v-for="action in ACTIONS"
      :key="action.kind"
      :data-bulk-cite="action.kind"
      :busy="running === action.kind"
      :busy-label="t('common.status.working')"
      @click="run(action.kind)"
    >{{ t(action.label) }}</PrksButton>
    <PrksButton data-bulk-annotated @click="annotate">{{ t('citations.annotated.open') }}</PrksButton>
  </div>
  <p v-if="style" class="meta-row" data-bulk-cite-style>{{ t('bulk.cite.style', { style }) }}</p>
  <div data-bulk-cite-incomplete role="status">
    <template v-if="incomplete.length">
      <p class="prks-bulk-cite-note">{{ t('bulk.cite.incomplete', { count: incomplete.length, files: filesText(targetIds().length) }) }}</p>
      <ul class="prks-bulk-cite-incomplete">
        <li v-for="row in incomplete" :key="row.id">
          <a :href="`#/works/${encodeURIComponent(row.id)}`">{{ row.title || t('common.untitled') }}</a>
          <span class="meta-row">{{ row.missing.map((field) => t(WITHOUT[field])).join(' · ') }}</span>
        </li>
      </ul>
    </template>
  </div>
</template>
