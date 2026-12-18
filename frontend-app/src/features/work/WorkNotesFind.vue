<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksIconButton from '../../components/PrksIconButton.vue'
import { t } from '../../i18n'
import { noteMatches, type NoteEditor } from './note-find'

const props = defineProps<{ editor: NoteEditor }>()
const emit = defineEmits<{ close: [] }>()
const cm = props.editor.codemirror
const original = cm.getScrollInfo()
const preview = props.editor.isPreviewActive()
const field = ref<HTMLInputElement>()
const query = ref('')
const index = ref(0)
const matches = computed(() => query.value ? noteMatches(cm.getValue(), query.value) : [])
const count = computed(() => matches.value.length)
const position = computed(() => count.value
  ? t('work.notes.findPosition', { index: index.value + 1, count: count.value })
  : query.value ? t('common.noResults') : '')
let marker: { clear(): void } | undefined
let changed = false
let destination: ReturnType<typeof cm.posFromIndex> | undefined
let observer: ResizeObserver | undefined
let pane: HTMLElement | null = null
const startHeight = window.innerHeight
const startWidth = window.innerWidth

// A software keyboard can shrink only the visual viewport. Keep the PDF
// mounted and leave zoomed pages and orientation changes alone.
function measureKeyboard() {
  if (!pane) return
  const view = window.visualViewport
  const height = Math.min(window.innerHeight, view?.height ?? window.innerHeight)
  const keyboard = pane.contains(document.activeElement) && window.innerWidth === startWidth
    && Math.abs((view?.scale ?? 1) - 1) < 0.02 && startHeight - height >= 120
  pane.toggleAttribute('data-find-keyboard', keyboard)
  if (keyboard) {
    pane.style.setProperty('--find-top', (view?.offsetTop ?? 0) + 'px')
    pane.style.setProperty('--find-height', height + 'px')
  }
}

function center() {
  if (!marker || changed || !count.value) return
  const pos = cm.posFromIndex(matches.value[index.value])
  const box = cm.charCoords(pos, 'local')
  cm.scrollTo(null, (box.top + box.bottom - cm.getScrollInfo().clientHeight) / 2)
}

function showMatch() {
  marker?.clear()
  marker = undefined
  if (!count.value) {
    cm.scrollTo(original.left, original.top)
    return
  }
  const offset = matches.value[index.value]
  marker = cm.markText(cm.posFromIndex(offset), cm.posFromIndex(offset + query.value.length), { className: 'notes-find-hit' })
  center()
}

watch(query, () => {
  index.value = 0
  showMatch()
})

function step(direction: number) {
  if (!count.value) return
  index.value = (index.value + count.value + direction) % count.value
  showMatch()
}

function goToMatch() {
  if (!count.value || changed) return
  const end = cm.posFromIndex(matches.value[index.value] + query.value.length)
  destination = end
  emit('close')
  cm.focus()
  cm.setCursor(end)
}

function keydown(event: KeyboardEvent) {
  if (event.isComposing || event.defaultPrevented) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    emit('close')
  } else if (event.key === 'Enter' && event.target === field.value) {
    event.preventDefault()
    step(event.shiftKey ? -1 : 1)
  }
}

// A typed edit or a replacement from sync invalidates every cached offset.
function invalidate() {
  changed = true
  emit('close')
}

onMounted(() => {
  pane = field.value?.closest('.work-notes-pane') ?? null
  if (window.matchMedia?.('(any-pointer: coarse)').matches) {
    window.addEventListener('resize', measureKeyboard)
    window.visualViewport?.addEventListener('resize', measureKeyboard)
    window.visualViewport?.addEventListener('scroll', measureKeyboard)
  }
  if (preview) props.editor.togglePreview()
  cm.on('change', invalidate)
  cm.refresh()
  field.value?.focus({ preventScroll: true })
  if (typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(center)
    const wrap = pane?.querySelector('.CodeMirror')
    if (wrap) observer.observe(wrap)
  }
})

onBeforeUnmount(() => {
  observer?.disconnect()
  cm.off('change', invalidate)
  marker?.clear()
  marker = undefined
  window.removeEventListener('resize', measureKeyboard)
  window.visualViewport?.removeEventListener('resize', measureKeyboard)
  window.visualViewport?.removeEventListener('scroll', measureKeyboard)
  pane?.removeAttribute('data-find-keyboard')
  pane?.style.removeProperty('--find-top')
  pane?.style.removeProperty('--find-height')
  const wrapper = pane?.querySelector('.CodeMirror')
  const restoreFocus = field.value?.parentElement?.contains(document.activeElement)
  void nextTick(() => {
    if (!pane?.isConnected || !wrapper || !pane.contains(wrapper)) return
    cm.refresh()
    if (changed) return
    if (destination) {
      cm.scrollIntoView(destination, 16)
      return
    }
    if (preview) props.editor.togglePreview()
    cm.scrollTo(original.left, original.top)
    if (restoreFocus) pane.querySelector<HTMLElement>('[data-notes-find-open]')?.focus({ preventScroll: true })
  })
})
</script>

<template>
  <div data-notes-find role="search" :aria-label="t('work.notes.find')" @keydown="keydown">
    <input ref="field" v-model="query" type="search" maxlength="512" class="prks-input" autocomplete="off"
      :aria-label="t('work.notes.find')" :placeholder="t('work.notes.findPlaceholder')" enterkeyhint="next">
    <span role="status" aria-atomic="true">{{ position }}</span>
    <PrksIconButton variant="ghost" :label="t('work.notes.previousMatch')" :title="t('work.notes.previousMatch')"
      :disabled="count < 2" data-previous @mousedown.prevent @click="step(-1)">
      <PrksIcon name="arrow-up" size="nav" />
    </PrksIconButton>
    <PrksIconButton variant="ghost" :label="t('work.notes.nextMatch')" :title="t('work.notes.nextMatch')"
      :disabled="count < 2" data-next @mousedown.prevent @click="step(1)">
      <PrksIcon name="arrow-down" size="nav" />
    </PrksIconButton>
    <PrksIconButton :label="t('work.notes.goToMatch')" :title="t('work.notes.goToMatch')"
      :disabled="!count" data-go-to-match @mousedown.prevent @click="goToMatch">
      <PrksIcon name="corner-down-left" size="nav" />
    </PrksIconButton>
  </div>
</template>

<style scoped>
[data-notes-find] {
  flex: none;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto repeat(3, auto);
  align-items: center;
  padding: var(--space-xs);
  border-bottom: 1px solid var(--border);
}
input { width: 100%; min-width: 0; }
[role="status"] {
  max-width: 5rem;
  overflow-wrap: anywhere;
  margin-inline: var(--space-sm) var(--space-xs);
  text-align: center;
  color: var(--text-secondary);
  font-size: var(--text-xs);
  font-variant-numeric: tabular-nums;
}
button:focus-visible { outline-offset: -2px; }
@media (max-width: 900px), (any-pointer: coarse) {
  input { min-height: 44px; font-size: max(1rem, 16px); }
  button { width: 44px; height: 44px; }
}
</style>
