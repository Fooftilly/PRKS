<script setup lang="ts">
import { computed, onMounted, ref, useId, watch } from 'vue'
import { useEventListener } from '@vueuse/core'
import PrksButton from '../../components/PrksButton.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import { t } from '../../i18n'
import { nameFilterKey } from '../name-filter'
import type { ProcessingQueue } from './queue'

const props = defineProps<{
  queue: ProcessingQueue
  drafts: ReadonlyMap<string, { title: string; author: string; year: string }>
  current?: string
  blocked: boolean
}>()
const emit = defineEmits<{ choose: [id: string]; close: [] }>()
const state = props.queue.state
const panel = ref<HTMLElement | null>(null)
const list = ref<HTMLElement | null>(null)
const inputId = useId()
const query = ref('')
const selected = ref(props.blocked)
const unsaved = ref(props.blocked)

const files = computed(() => state.items.map((item, index) => {
  const draft = props.drafts.get(item.id)
  const filename = item.original_filename
  const title = draft?.title || filename
  const detail = [title !== filename ? filename : '', draft?.author, draft?.year].filter(Boolean).join(' · ')
  return { id: item.id, position: index + 1, title, detail, key: nameFilterKey([title, detail].join(' ')) }
}))
const results = computed(() => {
  // Every word must match somewhere, like the other file filters.
  const terms = nameFilterKey(query.value).split(' ')
  return files.value.filter(row => (!selected.value || state.selected.has(row.id))
    && (!unsaved.value || state.dirty.has(row.id)) && terms.every(term => row.key.includes(term)))
})
watch([query, selected, unsaved], () => {
  if (list.value) list.value.scrollTop = 0
})

function field() {
  return panel.value?.querySelector<HTMLInputElement>('input[type=search]')
}

onMounted(() => {
  // Let touch users browse the list without first having to dismiss a keyboard.
  const target = window.matchMedia?.('(any-pointer: coarse)').matches || props.blocked ? panel.value : field()
  target?.focus()
})

// A phone keyboard can resize the viewport after focus has already moved.
// Leave other panes and pinch zoom alone.
function alignSearch(): void {
  if (window.visualViewport && Math.abs(window.visualViewport.scale - 1) > 0.02) return
  if (document.activeElement === field()) panel.value?.scrollIntoView?.({ block: 'start', inline: 'nearest' })
}

function resized(): void {
  if (document.activeElement === field()) requestAnimationFrame(alignSearch)
}
useEventListener(window, 'resize', resized)
if (window.visualViewport) useEventListener(window.visualViewport, 'resize', resized)

function submit(): void {
  if (results.value.length === 1) emit('choose', results.value[0]!.id)
  else list.value?.querySelector<HTMLButtonElement>('[data-finder-id]')?.focus()
}

function escape(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.isComposing || event.repeat) return
  event.preventDefault()
  event.stopPropagation()
  emit('close')
}
</script>

<template>
  <section ref="panel" class="queue-finder" tabindex="-1" :aria-label="t('processing.queue.find')" @keydown.esc="escape">
    <div class="queue-finder__tools" @focusin="alignSearch">
      <PrksNameFilter
        v-model="query" :input-id="inputId" :maxlength="512"
        :label="t('processing.queue.search')" :placeholder="t('processing.queue.placeholder')" @submit="submit"
      />
      <PrksButton variant="ghost" data-finder-close @click="emit('close')">{{ t('common.action.close') }}</PrksButton>
    </div>
    <div class="queue-finder__tools">
      <PrksButton
        size="sm" icon="check" :aria-pressed="selected" data-finder-selected @click="selected = !selected"
      >{{ t('processing.queue.selected') }}</PrksButton>
      <PrksButton
        size="sm" icon="pencil" :aria-pressed="unsaved" data-finder-unsaved @click="unsaved = !unsaved"
      >{{ t('processing.queue.unsaved') }}</PrksButton>
      <span class="meta-row" role="status">
        {{ t('processing.queue.matches', { count: results.length }) }}
      </span>
    </div>
    <p v-if="selected && unsaved && results.length" class="meta-row">{{ t('processing.queue.unsavedSelected') }}</p>
    <div ref="list" class="queue-finder__list">
      <p v-if="!results.length" class="meta-row">{{ t('processing.queue.noMatches') }}</p>
      <PrksButton
        v-for="row in results" :key="row.id" :aria-current="row.id === current ? 'true' : undefined"
        variant="ghost" :data-finder-id="row.id" @click="emit('choose', row.id)"
      >
        <span class="meta-row">{{ row.position }}</span>
        <span class="queue-finder__file">
          <strong>{{ row.title }}</strong>
          <span v-if="row.detail" class="meta-row">{{ row.detail }}</span>
          <span v-if="state.errors[row.id]" class="meta-row">{{ state.errors[row.id]?.() }}</span>
        </span>
        <span v-if="state.selected.has(row.id) || state.dirty.has(row.id)" class="queue-finder__flags">
          <span v-if="state.selected.has(row.id)">{{ t('processing.queue.selected') }}</span>
          <span v-if="state.dirty.has(row.id)">{{ t('processing.queue.unsaved') }}</span>
        </span>
      </PrksButton>
    </div>
    <PrksButton
      v-if="state.nextCursor" :busy="state.loading" :busy-label="t('common.status.loading')"
      data-finder-more @click="queue.load(true)"
    >{{ t('processing.queue.more') }}</PrksButton>
  </section>
</template>

<style scoped>
.queue-finder {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-content: start;
  /* Keep the field in place as matches narrow or a phone keyboard opens. */
  min-height: calc(100dvh - 9rem);
  /* Clear the sticky ribbon and tab bar above the stacked workspace. */
  scroll-margin-block-start: 6rem;
  gap: var(--space-sm);
  padding-block: var(--space-sm);
  border-top: 1px solid var(--border);
  font-variant-numeric: tabular-nums;
}
.queue-finder__tools {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-xs);
}
.queue-finder__tools :deep(.prks-name-filter) { flex: 1; min-width: 0; }
.queue-finder .meta-row { margin: 0; }
.queue-finder__tools .meta-row { margin-inline-start: auto; }
.queue-finder__tools :deep([aria-pressed="true"]) {
  background: var(--surface-selected);
  border-color: var(--accent);
  color: var(--accent-text);
}
.queue-finder__list {
  overflow: auto;
  max-height: 50dvh;
  border-block: 1px solid var(--border);
}
.queue-finder__list > p { padding: var(--space-md); }
.queue-finder__list :deep(.prks-btn) {
  width: 100%;
  min-height: var(--control-height-lg);
  height: auto;
  text-align: start;
  white-space: normal;
  overflow-wrap: anywhere;
  gap: var(--space-md);
  padding: var(--space-sm);
}
/* The pane clips outlines that extend past the first or last column. */
.queue-finder:focus-visible,
.queue-finder :deep(.prks-btn:focus-visible),
.queue-finder :deep(.prks-icon-btn:focus-visible),
.queue-finder :deep(.prks-input:focus-visible) {
  outline-offset: -2px;
}
.queue-finder__list :deep(.prks-btn + .prks-btn) { border-top: 1px solid var(--border); }
.queue-finder__list :deep([aria-current]) { background: var(--surface-selected); }
.queue-finder__file { flex: 1; min-width: 0; }
.queue-finder__file, .queue-finder__flags { display: grid; gap: var(--space-xs); }
.queue-finder__flags {
  color: var(--accent-text);
  font-size: var(--text-sm);
  text-align: end;
  max-width: 35%;
}
@media (max-width: 900px), (any-pointer: coarse) {
  .queue-finder :deep(.prks-btn) { min-height: 44px; }
  .queue-finder :deep(input) { font-size: max(16px, var(--text-md)); }
}
</style>
