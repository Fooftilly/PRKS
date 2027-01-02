<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch, watchEffect } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksState from '../../components/PrksState.vue'
import { useConnected } from '../../components/use-connected'
import { t } from '../../i18n'
import { foundExcerpt } from './found-text'
import { parseBangs, textToFindIn } from './bangs'
import { citation, type Highlight } from '../highlights/model'
import type { HighlightQuery } from '../highlights/records'
import { useHighlights } from '../highlights/use-highlights'
import HighlightChip from '../work/HighlightChip.vue'
import { pageReference } from '../passages/model'
import { highlightMeanings, meaningById } from '../work/highlight-meanings'

/** The highlights and the saved Passages of the Library that hold the words of a search. */
/** `search` can have bangs. `any`: it is a search in all fields. A new `generation` reads the same search again. */
const props = defineProps<{ search: string; any: boolean; generation: number; open: (row: Highlight, event: MouseEvent) => void }>()
/** How many the search finds with any meaning; null while that is not known. */
const count = defineModel<number | null>('count', { required: true })

const root = ref<HTMLElement | null>(null)
const meaning = ref('')
const words = computed(() => textToFindIn(props.search, 'highlights'))
/** Whether another part of the search says in which files. */
const limited = computed(() => {
  const { text, clauses } = parseBangs(props.search)
  const own = clauses.filter(({ kind }) => kind === 'highlights')
  return own.length < clauses.length || (own.length > 0 && !!text)
})
const query = shallowRef<HighlightQuery | null>(null)
watch(() => props.search, () => { meaning.value = '' }, { flush: 'sync' })
watch([() => props.search, () => props.any, meaning], ([search, any, meaning]) => {
  query.value = { scope: { kind: 'library' }, words: words.value, meaning, passages: true, ...(limited.value ? { search, any } : {}) }
}, { immediate: true })
const { phase, visible, works, count: found, stored, hasMore, more, showMore, read } = useHighlights(query, ref(true))
useConnected(() => void read())
watch([() => props.generation, () => props.search, () => props.any], ([, search, any], [, searchBefore, anyBefore]) => {
  if (search === searchBefore && any === anyBefore) void read()
})
watch(() => props.search, () => { count.value = null }, { flush: 'sync' })
watchEffect(() => {
  if (!meaning.value) count.value = phase.value === 'ready' ? found.value : null
})

const rows = computed(() => visible.value.map((row) => {
  const kind = meaningById(row.meaning)
  return {
    row,
    key: `${row.work_id}\n${row.id}`,
    href: `#/works/${encodeURIComponent(row.work_id)}`,
    icon: row.type === 'passage' ? 'quote' : kind?.icon,
    kind: row.type === 'passage' || row.passage_id ? t('search.highlights.passage') : kind?.name,
    text: foundExcerpt(row.text, words.value, 400),
    comment: foundExcerpt(row.comment, words.value, 280),
    source: citation(row, works.value.get(row.work_id)),
    place: typeof row.chapter === 'string'
      ? pageReference({ page_index_start: row.page_index, page_index_end: row.page_index, page_label_start: row.page_label, chapter: row.chapter })
      : t('search.highlights.page', { page: row.page_label || row.page_index + 1 }),
    title: works.value.get(row.work_id)?.title ?? '',
    state: row.text_state === 'unread' ? t('highlights.panel.unread')
      : row.text_state === 'failed' ? t('highlights.panel.failed')
        : row.text ? (row.text_state === 'earlier' ? t('highlights.panel.earlier') : '') : t('highlights.panel.noText'),
  }
}))

async function onMore(): Promise<void> {
  const next = rows.value.length
  await showMore()
  await nextTick()
  root.value?.querySelectorAll<HTMLElement>('.search-highlight__open')[next]?.focus()
}
</script>

<template>
  <section ref="root" class="search-highlights" data-search-highlights :aria-label="t('search.tabs.highlights')">
    <div v-if="count || meaning" class="search-highlights__tools">
      <p class="meta-row" role="status">{{ phase === 'ready' && meaning ? t('highlights.panel.count', { count: found }) : '' }}</p>
      <select v-model="meaning" class="prks-input" data-search-highlights-meaning :aria-label="t('highlights.panel.meaning')">
        <option value="">{{ t('highlights.panel.allMeanings') }}</option>
        <option v-for="each in highlightMeanings" :key="each.id" :value="each.id">{{ each.name }}</option>
      </select>
    </div>
    <PrksInlineMessage v-if="phase === 'ready' && stored">
      {{ t(stored === 'part' ? 'highlights.panel.storedPart' : 'highlights.panel.stored') }}
    </PrksInlineMessage>
    <PrksState v-if="phase === 'loading'" kind="loading" :message="t('common.status.loading')" />
    <PrksState v-else-if="phase === 'unavailable'" kind="empty" :message="t('highlights.panel.unavailable')" />
    <PrksState v-else-if="phase === 'failed'" kind="error" :message="t('highlights.panel.loadFailed')">
      <PrksButton size="sm" @click="read">{{ t('common.action.retry') }}</PrksButton>
    </PrksState>
    <PrksState v-else-if="!rows.length" kind="empty" :message="t('search.highlights.none')" />
    <template v-else>
      <ul class="search-highlights__list">
        <li v-for="each in rows" :key="each.key" class="search-highlight" :data-highlight-id="each.row.id">
          <a class="search-highlight__open" data-prks-pdf-place :href="each.href" @click="open(each.row, $event)" @auxclick="open(each.row, $event)">
            <HighlightChip :color="each.row.color || '#e2e8f0'" :icon="each.icon" />
            <span class="search-highlight__body">
              <span v-if="each.kind" class="prks-sr-only">{{ each.kind }}. </span>
              <span v-if="each.text.length" class="search-highlight__text">
                <template v-for="(part, at) in each.text" :key="at"><mark v-if="part.hit">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template>
              </span>
              <span v-if="each.state" class="search-highlight__state">{{ each.state }}</span>
              <span class="search-highlight__source" :title="each.source">{{ each.title }} · {{ each.place }}</span>
              <span v-if="each.comment.length" class="search-highlight__comment">
                <template v-for="(part, at) in each.comment" :key="at"><mark v-if="part.hit">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template>
              </span>
            </span>
          </a>
        </li>
      </ul>
      <div v-if="hasMore">
        <PrksButton size="sm" :busy="more === 'busy'" :busy-label="t('common.status.loading')" data-search-highlights-more @click="onMore">
          {{ t('highlights.panel.more') }}
        </PrksButton>
        <PrksInlineMessage v-if="more === 'failed'" tone="error" status>{{ t('highlights.panel.moreFailed') }}</PrksInlineMessage>
      </div>
    </template>
  </section>
</template>

<style scoped>
.search-highlights { display: grid; gap: var(--space-sm); }
.search-highlights__tools {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-sm);
}
.search-highlights__tools p { margin: 0; }
.search-highlights__tools select { width: auto; max-width: 100%; }
.search-highlights__list { margin: 0; padding: 0; list-style: none; }
.search-highlight { border-bottom: 1px solid var(--border); }
.search-highlight:first-child { border-top: 1px solid var(--border); }
.search-highlight__open {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: var(--space-md);
  padding: var(--space-md) 0;
  color: var(--text-primary);
  text-decoration: none;
  overflow-wrap: anywhere;
}
.search-highlight__body { display: grid; gap: var(--space-xs); }
.search-highlight__text {
  max-width: 75ch;
  font-family: var(--font-family-serif);
  font-size: var(--text-md);
  line-height: 1.5;
}
.search-highlight__open:hover .search-highlight__text { text-decoration: underline; }
.search-highlight__state,
.search-highlight__source { color: var(--text-secondary); font-size: var(--text-sm); }
.search-highlight__comment { max-width: 75ch; font-size: var(--text-sm); }
.search-highlight mark { color: inherit; background: var(--search-mark); }
</style>
