<script setup lang="ts">
/** What to keep of an item of an outside source: its PDF, its player, or only the entry. */
import { computed, ref } from 'vue'
import { whyNotSaved } from '../../../api/sources'
import PrksButton from '../../../components/PrksButton.vue'
import PrksField from '../../../components/PrksField.vue'
import PrksIcon from '../../../components/PrksIcon.vue'
import PrksInlineMessage from '../../../components/PrksInlineMessage.vue'
import { sourceHost, sourceOf } from '../../../domain/sources'
import { fileSizeText } from '../../../domain/labels'
import { formatters, t } from '../../../i18n'
import { joinFacts } from '../../../i18n/bidi'
import { formatByteSize } from './byte-size'
import { useNewFileState, type ItemKeep } from './state'

const emit = defineEmits<{
  again: []
  /** Another part, or all of them: the title follows. */
  part: []
  /** A PDF that somebody downloaded from the source. */
  file: [file: File]
}>()

const state = useNewFileState()
const picker = ref<HTMLInputElement | null>(null)
const item = computed(() => (typeof state.item.value === 'object' ? state.item.value : null))
const source = computed(() => state.itemAddress.value?.source ?? sourceOf(item.value?.source))
const site = computed(() => source.value?.nameInText ?? '')
const page = computed(() => item.value?.url ?? '')
const host = computed(() => (source.value ? sourceHost(source.value, page.value) : ''))
/** Nobody expects a PDF of a sound or a film that plays here. */
const why = computed(() => {
  const plays = item.value?.playable && (item.value.medium === 'audio' || item.value.medium === 'video')
  return item.value && !plays ? whyNotSaved(item.value) : ''
})

const size = (bytes: number) => (bytes ? formatByteSize(bytes) : '')

const choices = computed(() => {
  if (!item.value) return []
  const { pdfs, medium, saving, playable } = item.value
  const all: { keep: ItemKeep; icon: string; name: string; hint: string; size: string }[] = []
  if (saving === 'automatic' && pdfs.length) {
    all.push({ keep: 'pdf', icon: 'download', name: t('addSource.item.pdf'), hint: t('addSource.item.pdfHint'), size: size(state.sourcePdf.value?.size ?? 0) })
  }
  if (saving === 'by_hand') {
    all.push({ keep: 'file', icon: 'upload', name: t('addSource.item.file'), hint: t('addSource.item.pdfHint'), size: size(state.itemFile.value?.size ?? 0) })
  }
  if (playable) {
    const read = medium === 'book' || medium === 'other'
    all.push({
      keep: 'player', icon: read ? 'book' : 'play', hint: t('addSource.item.playerHint'), size: fileSizeText(0, 'MB'),
      name: t(read ? 'addSource.item.read' : 'addSource.item.play', { host: host.value }),
    })
  }
  all.push({ keep: 'entry', icon: 'link', name: t('addSource.item.entry'), hint: t('addSource.item.entryHint', { host: host.value }), size: '' })
  return all
})

const duration = (seconds: number | null) =>
  seconds ? formatters().number(Math.max(1, Math.round(seconds / 60)), { style: 'unit', unit: 'minute' }) : ''

function choosePdf(event: Event): void {
  state.sourcePdf.value = item.value?.pdfs[Number((event.target as HTMLSelectElement).value)] ?? null
}

function choosePart(event: Event): void {
  state.part.value = (event.target as HTMLSelectElement).value
  emit('part')
}

function picked(event: Event): void {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (file) emit('file', file)
}
</script>

<template>
  <PrksInlineMessage v-if="state.item.value === 'missing'" tone="warning" data-source-problem>{{ t('addSource.item.missing', { site }) }}</PrksInlineMessage>
  <div v-else-if="state.item.value === 'silent' || state.item.value === 'busy'" class="new-file-item__silent" data-source-problem>
    <PrksInlineMessage tone="warning">{{ t(state.item.value === 'busy' ? 'addSource.item.busyRecord' : 'addSource.item.silent', { site }) }}</PrksInlineMessage>
    <PrksButton size="sm" data-source-again :disabled="state.busy.value" @click="emit('again')">{{ t('addSource.item.again') }}</PrksButton>
  </div>
  <div v-else-if="item" class="new-file-item">
    <p v-if="why" class="prks-field__help" data-source-why>{{ why }}</p>
    <fieldset class="new-file-item__choices">
      <legend class="prks-field__label">{{ t('addSource.item.keep') }}</legend>
      <label
        v-for="choice in choices" :key="choice.keep"
        class="new-file-item__choice" :class="{ 'new-file-item__choice--chosen': state.keep.value === choice.keep }"
      >
        <input v-model="state.keep.value" type="radio" name="new-file-item-keep" :value="choice.keep" :disabled="state.busy.value" :aria-describedby="`new-file-item-hint-${choice.keep}`">
        <span class="new-file-item__icon" aria-hidden="true"><PrksIcon :name="choice.icon" /></span>
        <span class="new-file-item__name">
          {{ choice.name }}
          <span :id="`new-file-item-hint-${choice.keep}`" class="prks-field__help">{{ choice.hint }}</span>
        </span>
        <span class="new-file-item__size">{{ choice.size }}</span>
      </label>
    </fieldset>
    <PrksField v-if="state.keep.value === 'pdf' && item.pdfs.length > 1" for-id="new-file-item-pdf" :label="t('addSource.item.whichPdf')">
      <select id="new-file-item-pdf" class="prks-input" :value="item.pdfs.indexOf(state.sourcePdf.value!)" :disabled="state.busy.value" @change="choosePdf">
        <option v-for="(pdf, index) in item.pdfs" :key="pdf.name" :value="index">{{ joinFacts([pdf.title || pdf.name, size(pdf.size)]) }}</option>
      </select>
    </PrksField>
    <div v-if="state.keep.value === 'file'" class="new-file-item__file" data-source-file>
      <a class="prks-btn prks-btn--secondary" :href="page" target="_blank" rel="noopener noreferrer">{{ t('addSource.item.openPage', { host }) }}<span class="prks-sr-only">{{ ' ' + t('work.surface.newTab') }}</span></a>
      <PrksButton id="new-file-item-file" :disabled="state.busy.value" aria-describedby="new-file-item-file-error" @click="picker?.click()">{{ t(state.itemFile.value ? 'addSource.item.otherFile' : 'addSource.item.chooseFile') }}</PrksButton>
      <p class="prks-field__help" role="status">{{ state.itemFile.value?.name ?? t('addSource.item.fileHow') }}</p>
      <input ref="picker" class="hidden" type="file" accept="application/pdf,.pdf" :aria-label="t('addSource.item.chooseFile')" @change="picked">
      <p id="new-file-item-file-error" class="folder-field-error" :class="{ hidden: !state.errors.itemFile }" role="alert">{{ state.errors.itemFile }}</p>
    </div>
    <PrksField v-if="state.keep.value === 'player' && item.parts.length > 1" for-id="new-file-item-part" :label="t('addSource.item.whichPart')">
      <select id="new-file-item-part" class="prks-input" :value="state.part.value" :disabled="state.busy.value" @change="choosePart">
        <option value="">{{ t('addSource.item.all', { count: item.parts.length }) }}</option>
        <option v-for="one in item.parts" :key="one.id" :value="one.id">{{ joinFacts([one.title || one.name, duration(one.seconds)]) }}</option>
      </select>
    </PrksField>
  </div>
</template>

<style scoped>
.new-file-item, .new-file-item__silent { display: grid; justify-items: start; gap: var(--space-sm); }
.new-file-item > * { justify-self: stretch; }
.new-file-item__choices { display: grid; min-width: 0; margin: 0; padding: 0; gap: var(--space-xs); border: 0; }
.new-file-item__choices > legend { margin-bottom: var(--space-xs); padding: 0; }
.new-file-item__choice {
  display: grid;
  grid-template-columns: auto auto minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--space-sm);
  padding: var(--space-sm) var(--space-md);
  border: 1px solid var(--border);
  cursor: pointer;
}
.new-file-item__choice:hover { background: var(--hover-overlay); }
.new-file-item__choice--chosen, .new-file-item__choice--chosen:hover { border-color: var(--border-strong); background: var(--surface-selected); }
.new-file-item__choice > input { width: 1rem; height: 1rem; margin: 0; accent-color: var(--accent); }
.new-file-item__icon { display: inline-flex; color: var(--text-secondary); }
.new-file-item__name { display: grid; font-weight: var(--weight-semibold); }
.new-file-item__name > .prks-field__help { margin: 0; font-weight: var(--weight-normal); }
.new-file-item__size { color: var(--text-secondary); font-weight: var(--weight-normal); font-size: var(--text-sm); white-space: nowrap; }
.new-file-item__file { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); }
.new-file-item__file > p { flex: 1 0 100%; margin: 0; overflow-wrap: anywhere; }
</style>
