<script setup lang="ts">
/** What can be done with the marked words of a book, as in the PDF reader. */
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import { bindFloatingPosition } from '../../floating/bind-floating-position'
import { t } from '../../i18n'
import HighlightChip from '../work/HighlightChip.vue'
import { highlightMeanings } from '../work/highlight-meanings'

const props = defineProps<{
  /** Stands where the marked words are. */
  anchor: () => HTMLElement | null
  /** False for a Reader, and while the highlights are not read. */
  editable: boolean
  busy: boolean
  notice: PassageNotice | null
}>()
const emit = defineEmits<{ highlight: [meaning: string]; passage: []; project: []; copy: []; follow: [action: PassageNotice['actions'][number]]; close: [] }>()

const menu = ref<HTMLElement | null>(null)
let stop = () => {}
function place(): void {
  stop()
  const anchor = props.anchor()
  const host = menu.value?.offsetParent
  if (anchor && menu.value && host) stop = bindFloatingPosition(anchor, menu.value, host)
}
onMounted(place)
onBeforeUnmount(() => stop())
watch(() => [props.notice, props.editable], async () => {
  // The button that was used is gone.
  const held = !!menu.value?.contains(document.activeElement)
  await nextTick()
  if (held && !menu.value?.contains(document.activeElement)) menu.value?.querySelector('button')?.focus()
}, { flush: 'pre' })
/** A press on the menu would take the mark off the words. */
const keep = (event: Event) => event.preventDefault()
const chosen = () => window.prksHighlightMeanings?.chosen() ?? ''
defineExpose({ place })
</script>

<template>
  <div ref="menu" class="book-selection" role="toolbar" :aria-label="t('book.selection')" data-book-selection @pointerdown="keep" @mousedown="keep" @keydown.esc.stop.prevent="emit('close')">
    <span class="book-selection__notice" role="status">{{ notice?.message }}</span>
    <template v-if="notice">
      <PrksButton v-for="action in notice.actions" :key="action.label" size="sm" :busy="busy" @click="emit('follow', action)">{{ action.label }}</PrksButton>
    </template>
    <template v-else>
      <div v-if="editable" class="book-selection__meanings" role="group" :aria-label="t('pdfViewer.meanings')">
        <button
          v-for="(meaning, index) in highlightMeanings" :key="meaning.id" type="button" class="book-selection__meaning" :aria-pressed="meaning.id === chosen()"
          :aria-keyshortcuts="String(index + 1)" :title="`${t('pdfViewer.highlightAs', { meaning: meaning.name })} (${index + 1})`" :data-meaning="meaning.id" @click="emit('highlight', meaning.id)"
        ><HighlightChip :color="meaning.color" :icon="meaning.icon" /><span>{{ meaning.name }}</span></button>
      </div>
      <div class="book-selection__actions">
        <PrksButton v-if="editable" size="sm" variant="ghost" icon="quote" :busy="busy" data-save-passage :title="t('passages.capture.action')" @click="emit('passage')">{{ t('book.passage') }}</PrksButton>
        <PrksButton v-if="editable" size="sm" variant="ghost" icon="folder-kanban" :busy="busy" data-to-project :title="t('passages.capture.toProject')" @click="emit('project')">{{ t('book.project') }}</PrksButton>
        <PrksButton size="sm" variant="ghost" icon="copy" data-copy-words @click="emit('copy')">{{ t('pdfViewer.copy') }}</PrksButton>
      </div>
    </template>
  </div>
</template>

<style scoped>
.book-selection { position: absolute; z-index: var(--z-toolbar); top: 0; left: 0; display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-xs); box-sizing: border-box; width: max-content; max-width: min(340px, calc(100% - 16px)); padding: var(--space-xs); border: 1px solid var(--border); background: var(--surface); color: var(--text-primary); box-shadow: var(--shadow-sm); user-select: none; }
.book-selection__notice { padding: 0 var(--space-xs); font-size: var(--text-sm); font-weight: var(--weight-semibold); }
.book-selection__notice:empty { position: absolute; }
.book-selection__meanings { display: flex; flex: 1 1 100%; flex-wrap: wrap; border-bottom: 1px solid var(--border); }
.book-selection__meaning { display: flex; flex: 1 1 74px; flex-direction: column; align-items: center; gap: 4px; min-width: 0; min-height: 44px; padding: 6px 2px 4px; border: 0; background: none; color: inherit; font: inherit; font-size: var(--text-xs); line-height: 1.2; cursor: pointer; overflow-wrap: anywhere; }
.book-selection__meaning:hover { background: var(--hover-overlay); }
.book-selection__meaning:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
.book-selection__meaning[aria-pressed='true'] :deep(.prks-highlight-chip) { outline: 2px solid var(--text-primary); outline-offset: 1px; }
.book-selection__actions { display: flex; flex-wrap: wrap; }
@media (any-pointer: coarse) { .book-selection__actions :deep(.prks-btn) { min-height: 44px; } }
</style>
