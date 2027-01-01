<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useId } from 'vue'
import { noteFinalPrksTransportFailure } from '../../../api/http'
import { listProcessingItems, processingErrorMessage, type ProcessingItem } from '../../../api/processing-items'
import PrksButton from '../../../components/PrksButton.vue'
import PrksInlineMessage from '../../../components/PrksInlineMessage.vue'
import PrksNameFilter from '../../../components/PrksNameFilter.vue'
import { t, type LiveText } from '../../../i18n'
import { joinFacts } from '../../../i18n/bidi'
import { nameFilterKey, nameMatches } from '../../name-filter'

/** Choose one PDF that waits in Files for Processing. */
defineProps<{ disabled: boolean }>()
const emit = defineEmits<{ choose: [itemId: string, revision: number]; close: [] }>()

const heading = ref<HTMLElement | null>(null)
const headingId = useId()
const items = shallowRef<ProcessingItem[] | null>(null)
const failure = shallowRef<LiveText>(() => '')
const term = ref('')
/** A list that got short keeps the filter: it may hide rows or hold the focus. */
const filtered = ref(false)
const request = new AbortController()

const named = computed(() => (items.value ?? []).map(({ id, revision, original_filename: file, draft }) => {
  const title = draft?.title?.trim() || file
  const detail = joinFacts([title === file ? '' : file, draft?.author_text, draft?.year])
  return { id, revision, title, detail, key: nameFilterKey(`${title} ${detail}`) }
}))
const shown = computed(() => named.value.filter((item) => nameMatches(item.key, term.value)))

/** Reads the queue as it is now. */
async function load(): Promise<void> {
  try {
    const all: ProcessingItem[] = []
    let cursor: string | null = null
    do {
      const page = await listProcessingItems({ cursor, signal: request.signal })
      all.push(...page.items.filter((item) => item.media_format === null))
      cursor = page.nextCursor
    } while (cursor)
    items.value = all
    if (all.length > 6) filtered.value = true
  } catch (error) {
    if (!request.signal.aborted) {
      noteFinalPrksTransportFailure(error)
      const text = processingErrorMessage(error, '')
      failure.value = () => text || t('work.pdfFile.queueFailed')
    }
  }
}
defineExpose({ load })

onMounted(() => {
  void nextTick(() => heading.value?.focus())
  void load()
})
onBeforeUnmount(() => request.abort())
</script>

<template>
  <section class="queued-pdfs" :aria-labelledby="headingId" data-prks-queued-pdfs @keydown.esc.stop.prevent="emit('close')">
    <div class="queued-pdfs__head">
      <h3 :id="headingId" ref="heading" class="queued-pdfs__title" tabindex="-1">{{ t('work.pdfFile.chooseQueued') }}</h3>
      <PrksButton variant="ghost" size="sm" @click="emit('close')">{{ t('common.action.close') }}</PrksButton>
    </div>
    <PrksInlineMessage v-if="failure()" tone="error" status>{{ failure() }}</PrksInlineMessage>
    <p v-else-if="!items" class="meta-row" role="status">{{ t('common.status.loading') }}</p>
    <p v-else-if="!items.length" class="meta-row" role="status">{{ t('processing.queue.empty') }}</p>
    <template v-else>
      <p class="meta-row">{{ t('work.pdfFile.queuedHint') }}</p>
      <PrksNameFilter v-if="filtered" v-model="term" :input-id="`${headingId}-find`" :label="t('processing.queue.search')" :placeholder="t('processing.queue.placeholder')" />
      <ul class="queued-pdfs__list">
        <li v-for="item in shown" :key="item.id">
          <button type="button" class="queued-pdfs__row" :disabled="disabled" @click="emit('choose', item.id, item.revision)">
            <span class="queued-pdfs__name">{{ item.title }}</span>
            <span v-if="item.detail" class="meta-row">{{ item.detail }}</span>
          </button>
        </li>
      </ul>
      <p v-if="!shown.length" class="meta-row" role="status">{{ t('processing.queue.noMatches') }}</p>
    </template>
  </section>
</template>

<style scoped>
.queued-pdfs {
  padding: var(--space-md);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface);
}
.queued-pdfs__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-sm);
}
.queued-pdfs__title {
  margin: 0;
  font-size: var(--text-md);
  font-weight: var(--weight-semibold);
}
.queued-pdfs__title:focus {
  outline: none;
}
.queued-pdfs__list {
  max-height: 16rem;
  margin: var(--space-sm) 0 0;
  padding: 0;
  overflow-y: auto;
  list-style: none;
}
.queued-pdfs__row {
  display: block;
  width: 100%;
  padding: var(--space-sm);
  border: 0;
  border-top: 1px solid var(--border);
  background: none;
  color: inherit;
  font: inherit;
  text-align: start;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.queued-pdfs__row:hover:not(:disabled) {
  background: var(--surface-muted);
}
.queued-pdfs__row:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: -2px;
}
.queued-pdfs__name {
  display: block;
  font-weight: var(--weight-medium);
}
@media (max-width: 900px), (any-pointer: coarse) {
  .queued-pdfs__row {
    min-height: 44px;
  }
}
</style>
