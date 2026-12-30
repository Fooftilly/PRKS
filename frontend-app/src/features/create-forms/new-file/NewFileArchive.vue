<script setup lang="ts">
/** What to keep of an item of the Internet Archive (#2368): the PDF, its player, or only the entry. */
import { computed } from 'vue'
import PrksButton from '../../../components/PrksButton.vue'
import PrksField from '../../../components/PrksField.vue'
import PrksIcon from '../../../components/PrksIcon.vue'
import PrksInlineMessage from '../../../components/PrksInlineMessage.vue'
import { fileSizeText } from '../../../domain/labels'
import { formatters, t } from '../../../i18n'
import { joinFacts } from '../../../i18n/bidi'
import { formatByteSize } from './byte-size'
import { useNewFileState, type ArchiveKeep } from './state'

const emit = defineEmits<{
  again: []
  /** Another recording, or all of them: the title follows. */
  recording: []
}>()

const state = useNewFileState()
const item = computed(() => (typeof state.archive.value === 'object' ? state.archive.value : null))

const choices = computed(() => {
  if (!item.value) return []
  const { pdfs, medium } = item.value
  const all: { keep: ArchiveKeep; icon: string; name: string; hint: string; size: string }[] = []
  if (pdfs.length) {
    all.push({ keep: 'pdf', icon: 'download', name: t('addSource.archive.pdf'), hint: t('addSource.archive.pdfHint'), size: formatByteSize(state.archivePdf.value?.size ?? 0) })
  }
  if (medium !== 'other') {
    all.push({
      keep: 'player', icon: medium === 'book' ? 'book' : 'play', hint: t('addSource.archive.playerHint'), size: fileSizeText(0, 'MB'),
      name: medium === 'book' ? t('addSource.archive.read') : t('addSource.archive.play'),
    })
  }
  all.push({ keep: 'entry', icon: 'link', name: t('addSource.archive.entry'), hint: t('addSource.archive.entryHint'), size: '' })
  return all
})

const duration = (seconds: number | null) =>
  seconds ? formatters().number(Math.max(1, Math.round(seconds / 60)), { style: 'unit', unit: 'minute' }) : ''

function choosePdf(event: Event): void {
  state.archivePdf.value = item.value?.pdfs[Number((event.target as HTMLSelectElement).value)] ?? null
}

function chooseRecording(event: Event): void {
  state.recording.value = (event.target as HTMLSelectElement).value
  emit('recording')
}
</script>

<template>
  <PrksInlineMessage v-if="state.archive.value === 'missing'" tone="warning" data-archive-problem>{{ t('addSource.archive.missing') }}</PrksInlineMessage>
  <div v-else-if="state.archive.value === 'silent'" class="new-file-archive__silent" data-archive-problem>
    <PrksInlineMessage tone="warning">{{ t('addSource.archive.silent') }}</PrksInlineMessage>
    <PrksButton size="sm" data-archive-again :disabled="state.busy.value" @click="emit('again')">{{ t('addSource.archive.again') }}</PrksButton>
  </div>
  <div v-else-if="item" class="new-file-archive">
    <p v-if="item.lend_only" class="prks-field__help">{{ t('addSource.archive.lendOnly') }}</p>
    <fieldset class="new-file-archive__choices">
      <legend class="prks-field__label">{{ t('addSource.archive.keep') }}</legend>
      <label
        v-for="choice in choices" :key="choice.keep"
        class="new-file-archive__choice" :class="{ 'new-file-archive__choice--chosen': state.keep.value === choice.keep }"
      >
        <input v-model="state.keep.value" type="radio" name="new-file-archive-keep" :value="choice.keep" :disabled="state.busy.value" :aria-describedby="`new-file-archive-hint-${choice.keep}`">
        <span class="new-file-archive__icon" aria-hidden="true"><PrksIcon :name="choice.icon" /></span>
        <span class="new-file-archive__name">
          {{ choice.name }}
          <span :id="`new-file-archive-hint-${choice.keep}`" class="prks-field__help">{{ choice.hint }}</span>
        </span>
        <span class="new-file-archive__size">{{ choice.size }}</span>
      </label>
    </fieldset>
    <PrksField v-if="state.keep.value === 'pdf' && item.pdfs.length > 1" for-id="new-file-archive-pdf" :label="t('addSource.archive.whichPdf')">
      <select id="new-file-archive-pdf" class="prks-input" :value="item.pdfs.indexOf(state.archivePdf.value!)" :disabled="state.busy.value" @change="choosePdf">
        <option v-for="(pdf, index) in item.pdfs" :key="pdf.name" :value="index">{{ joinFacts([pdf.title || pdf.name, formatByteSize(pdf.size)]) }}</option>
      </select>
    </PrksField>
    <PrksField v-if="state.keep.value === 'player' && item.recordings.length > 1" for-id="new-file-archive-recording" :label="t('addSource.archive.whichRecording')">
      <select id="new-file-archive-recording" class="prks-input" :value="state.recording.value" :disabled="state.busy.value" @change="chooseRecording">
        <option value="">{{ t('addSource.archive.all', { count: item.recordings.length }) }}</option>
        <option v-for="one in item.recordings" :key="one.url" :value="one.url">{{ joinFacts([one.title || one.name, duration(one.seconds)]) }}</option>
      </select>
    </PrksField>
  </div>
</template>

<style scoped>
.new-file-archive, .new-file-archive__silent { display: grid; justify-items: start; gap: var(--space-sm); }
.new-file-archive > * { justify-self: stretch; }
.new-file-archive__choices { display: grid; min-width: 0; margin: 0; padding: 0; gap: var(--space-xs); border: 0; }
.new-file-archive__choices > legend { margin-bottom: var(--space-xs); padding: 0; }
.new-file-archive__choice {
  display: grid;
  grid-template-columns: auto auto minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--space-sm);
  padding: var(--space-sm) var(--space-md);
  border: 1px solid var(--border);
  cursor: pointer;
}
.new-file-archive__choice:hover { background: var(--hover-overlay); }
.new-file-archive__choice--chosen, .new-file-archive__choice--chosen:hover { border-color: var(--border-strong); background: var(--surface-selected); }
.new-file-archive__choice > input { width: 1rem; height: 1rem; margin: 0; accent-color: var(--accent); }
.new-file-archive__icon { display: inline-flex; color: var(--text-secondary); }
.new-file-archive__name { display: grid; font-weight: var(--weight-semibold); }
.new-file-archive__name > .prks-field__help { margin: 0; font-weight: var(--weight-normal); }
.new-file-archive__size { color: var(--text-secondary); font-weight: var(--weight-normal); font-size: var(--text-sm); white-space: nowrap; }
</style>
