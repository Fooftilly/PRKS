<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { processingItemThumbnailUrl, type ProcessingItem } from '../../api/processing-items'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { t } from '../../i18n'
import { textFormat } from '../text-file/formats'
import type { ProcessingDeparture, ProcessingQueueState } from './queue'

const props = defineProps<{
  state: ProcessingQueueState
  current?: string
  batchPending: boolean
  /** Titles as the drafts have them now. */
  titles: ReadonlyMap<string, { title: string }>
}>()
const emit = defineEmits<{
  choose: [id: string]
  /** The picture was pressed: show the PDF itself. */
  look: [id: string]
  toggle: [id: string, on: boolean]
  /** A departure was shown long enough. */
  forget: [id: string]
}>()

/** How long an imported file stays in the list. It stays longer under the pointer and the focus. */
const DEPARTURE_MS = 6000

type Row = { key: string; item: ProcessingItem; gone?: undefined } | { key: string; gone: ProcessingDeparture; item?: undefined }

const rows = computed<Row[]>(() => {
  const list: Row[] = []
  const leaving = (before: string | null) => {
    for (const gone of props.state.departures) if (gone.before === before) list.push({ key: 'gone:' + gone.id, gone })
  }
  for (const item of props.state.items) {
    leaving(item.id)
    list.push({ key: item.id, item })
  }
  leaving(null)
  return list
})

const list = ref<HTMLElement | null>(null)
const timers = new Map<string, ReturnType<typeof setTimeout>>()

function hold(id: string): void {
  clearTimeout(timers.get(id))
  timers.delete(id)
}

function release(id: string): void {
  hold(id)
  timers.set(id, setTimeout(() => {
    timers.delete(id)
    const row = list.value?.querySelector(`[data-processing-departure="${id}"]`)
    // The focus or the pointer can have come back by a way that told nothing.
    if (row?.matches(':focus-within, :hover')) release(id)
    else emit('forget', id)
  }, DEPARTURE_MS))
}

watch(() => props.state.departures.map((one) => one.id), (ids) => {
  for (const id of ids) if (!timers.has(id)) release(id)
  for (const id of [...timers.keys()]) if (!ids.includes(id)) hold(id)
}, { immediate: true })
onBeforeUnmount(() => { for (const id of [...timers.keys()]) hold(id) })

// Only move the queue, never the draft or the page around it.
watch(() => props.current, () => {
  const box = list.value
  const row = box?.querySelector<HTMLElement>('.is-current')
  if (!box || !row) return
  const bounds = box.getBoundingClientRect()
  const rect = row.getBoundingClientRect()
  if (rect.top < bounds.top) box.scrollTop += rect.top - bounds.top
  else if (rect.bottom > bounds.top + box.clientHeight) box.scrollTop += rect.bottom - bounds.top - box.clientHeight
}, { flush: 'post' })

/** What tells one file from another: the draft's title, else what the PDF says. */
function about(item: ProcessingItem): string {
  const title = props.titles.get(item.id)?.title || item.draft?.title.trim()
  if (title) return title
  const pdf = item.pdf
  if (!pdf) return ''
  if (pdf.state === 'protected') return t(item.media_format === 'epub' ? 'processing.row.protectedBook' : 'processing.row.protected')
  if (pdf.state === 'unreadable') return t(item.media_format === 'epub' ? 'processing.row.unreadableBook' : 'processing.row.unreadable')
  return pdf.title || pdf.first_line || (pdf.has_text ? '' : t('processing.row.scan'))
}

const noPicture = ref(new Set<string>())
const hasPicture = (item: ProcessingItem) => !textFormat(item.media_format) && !noPicture.value.has(item.id) && (item.pdf?.state ?? 'read') === 'read'

defineExpose({
  /** Moves the focus to the link of the newest imported file. */
  focusImported(): boolean {
    const links = list.value?.querySelectorAll<HTMLElement>('[data-processing-departure] a')
    const link = links?.[links.length - 1]
    link?.focus()
    return !!link
  },
})
</script>

<template>
  <nav ref="list" class="processing-queue" :aria-label="t('processing.queueLabel')" data-processing-queue-list>
    <template v-for="row in rows" :key="row.key">
      <div v-if="row.gone" class="processing-queue__row processing-queue__row--gone" :data-processing-departure="row.gone.id">
        <PrksIcon name="check" size="nav" />
        <span class="processing-queue__name">{{ row.gone.count === 1
          ? t('processing.queue.imported', { work: row.gone.title })
          : t('processing.row.importedMany', { count: row.gone.count }) }}</span>
        <a v-if="row.gone.count === 1" :href="`#/works/${encodeURIComponent(row.gone.workId)}`" :aria-label="t('processing.row.openWork', { work: row.gone.title })">{{ t('processing.row.open') }}</a>
      </div>
      <div v-else class="processing-queue__row" :class="{ 'is-current': row.item.id === current }" :data-processing-row="row.item.id">
        <label data-prks-edit>
          <input
            type="checkbox" :checked="state.selected.has(row.item.id)" :disabled="batchPending || state.busy.has(row.item.id)"
            :aria-label="t('processing.card.select', { file: row.item.original_filename })"
            @change="emit('toggle', row.item.id, ($event.target as HTMLInputElement).checked)"
          >
        </label>
        <button
          type="button" class="processing-queue__picture" tabindex="-1" aria-hidden="true"
          :title="t('processing.row.look')" data-processing-picture @click="emit('look', row.item.id)"
        >
          <img
            v-if="hasPicture(row.item)" :src="processingItemThumbnailUrl(row.item.id)" alt="" loading="lazy" decoding="async"
            @error="noPicture.add(row.item.id)"
          >
        </button>
        <PrksButton variant="ghost" :title="row.item.original_filename" :aria-current="row.item.id === current ? 'true' : undefined" @click="emit('choose', row.item.id)">
          <span class="processing-queue__name">{{ row.item.original_filename }}</span>
          <small v-if="state.errors[row.item.id]" class="processing-queue__error">{{ state.errors[row.item.id]?.() }}</small>
          <small v-else-if="state.dirty.has(row.item.id)">{{ t('processing.card.unsaved') }}</small>
          <small v-else class="processing-queue__about" dir="auto">{{ about(row.item) }}</small>
        </PrksButton>
      </div>
    </template>
  </nav>
</template>

<style scoped>
.processing-queue { overflow: auto; }
.processing-queue__row {
  display: flex;
  align-items: center;
  gap: var(--space-xs);
  height: 4rem;
  padding-inline-end: var(--space-xs);
  border-bottom: 1px solid var(--border);
}
.processing-queue__row.is-current { background: var(--surface-selected); }
.processing-queue__row label {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  min-width: var(--control-height-md);
  min-height: var(--control-height-md);
  cursor: pointer;
}
.processing-queue__row input {
  margin: 0;
  width: 1rem;
  height: 1rem;
  accent-color: var(--accent);
}
.processing-queue__picture {
  flex: none;
  width: 36px;
  height: 50px;
  padding: 0;
  overflow: hidden;
  border: 1px solid var(--border);
  background: var(--surface);
  cursor: pointer;
}
.processing-queue__picture img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: top;
}
.processing-queue__row :deep(.prks-btn) {
  flex: 1;
  min-width: 0;
  height: 100%;
  padding-inline: var(--space-sm);
  flex-direction: column;
  align-items: flex-start;
  gap: 0;
  text-align: start;
}
.processing-queue__row :deep(.prks-btn:focus-visible) { outline-offset: -2px; }
.processing-queue__name,
.processing-queue__row small {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.processing-queue__row small {
  min-height: 1lh;
  color: var(--text-secondary);
  font-weight: var(--weight-normal);
}
.processing-queue__row small.processing-queue__error { color: var(--text-danger); }
.processing-queue__row--gone {
  gap: var(--space-sm);
  padding-inline: var(--space-sm);
  font-size: var(--text-sm);
  color: var(--text-secondary);
}
.processing-queue__row--gone .processing-queue__name {
  display: -webkit-box;
  flex: 1;
  min-width: 0;
  white-space: normal;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.processing-queue__row--gone a {
  flex: none;
  padding: var(--space-sm);
  color: var(--accent-text);
}
@media (max-width: 900px), (any-pointer: coarse) {
  .processing-queue__row label { min-width: 44px; min-height: 44px; }
  .processing-queue__row--gone a { min-height: 44px; display: inline-flex; align-items: center; }
}
</style>
