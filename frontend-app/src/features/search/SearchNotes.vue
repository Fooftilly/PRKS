<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { fetchFoundNotes, MAX_FOUND_NOTES, type FoundNote, type FoundNotes } from '../../api/found-notes'
import { isAbortError, noteFinalPrksTransportFailure, PrksApiError } from '../../api/http'
import PrksButton from '../../components/PrksButton.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksState from '../../components/PrksState.vue'
import { useConnected } from '../../components/use-connected'
import { t } from '../../i18n'
import { noteName } from '../notes/view'
import { textToFindIn } from './bangs'
import { textsToFind, type FoundPlace } from './found-place'
import { foundExcerpt, matchParts } from './found-text'

/** The free Notes and the notes of files that hold the words of a search. `search` can have bangs. `any`: it is a search in all fields.
 * A new `generation` reads the same search again. */
const props = defineProps<{ search: string; any: boolean; generation: number }>()
/** How many the search finds; null while that is not known. */
const count = defineModel<number | null>('count', { required: true })

const STEP = 50
const root = ref<HTMLElement | null>(null)
const phase = ref<'loading' | 'ready' | 'unavailable' | 'failed'>('loading')
const found = shallowRef<FoundNotes>({ notes: [], total: 0 })
const more = ref<'' | 'busy' | 'failed'>('')
let reading: AbortController | null = null

const keyOf = (note: FoundNote): string => `${note.kind}-${note.id}`

async function read(): Promise<void> {
  reading?.abort()
  const mine = (reading = new AbortController())
  more.value = ''
  // A list that is read again keeps its length.
  const limit = Math.min(MAX_FOUND_NOTES, Math.max(1, Math.ceil(found.value.notes.length / STEP)) * STEP)
  try {
    const answer = await fetchFoundNotes(props.search, props.any, { limit, offset: 0 }, mine.signal)
    if (reading !== mine) return
    found.value = answer
    count.value = answer.total
    phase.value = 'ready'
  } catch (error) {
    if (reading !== mine || isAbortError(error)) return
    const answered = error instanceof PrksApiError
    if (!answered) noteFinalPrksTransportFailure(error)
    count.value = null
    phase.value = answered ? 'failed' : 'unavailable'
  }
}

watch([() => props.search, () => props.any, () => props.generation], ([search, any], [searchBefore, anyBefore]) => {
  if (search !== searchBefore || any !== anyBefore) {
    phase.value = 'loading'
    count.value = null
    found.value = { notes: [], total: 0 }
  }
  void read()
}, { immediate: true })
useConnected(() => void read())
let stop: (() => void) | undefined
onMounted(() => { stop = window.prksNoteRecords?.onChange(() => void read()) })
onBeforeUnmount(() => {
  stop?.()
  reading?.abort()
  reading = null
})

const words = computed(() => textToFindIn(props.search, 'notes'))
const rows = computed(() => found.value.notes.map((row) => {
  const free = row.kind === 'note'
  const text = window.prksPlainNoteText?.(row.text || row.excerpt) ?? (row.text || row.excerpt)
  return {
    key: keyOf(row),
    href: `#/${free ? 'notes' : 'works'}/${encodeURIComponent(row.id)}`,
    icon: free ? 'notebook-pen' : 'file-text',
    kind: t(free ? 'search.notes.free' : 'search.notes.file'),
    title: matchParts((free ? noteName({ title: row.title, excerpt: row.excerpt }) : row.title) || t('common.untitled'), words.value),
    text: foundExcerpt(text, words.value, 280),
    place: row.in_text ? JSON.stringify({ ownerId: row.id, field: 'notes', texts: textsToFind(words.value) } satisfies FoundPlace) : undefined,
  }
}))

async function onMore(): Promise<void> {
  const next = rows.value.length
  const mine = reading
  if (!mine || more.value === 'busy') return
  more.value = 'busy'
  try {
    const part = await fetchFoundNotes(props.search, props.any, { limit: STEP, offset: next }, mine.signal)
    if (reading !== mine) return
    const known = new Set(found.value.notes.map(keyOf))
    const added = part.notes.filter((note) => !known.has(keyOf(note)))
    const notes = [...found.value.notes, ...added]
    // Notes that moved between two reads can leave a part without a new one: it was the last.
    found.value = { notes, total: added.length ? part.total : notes.length }
    count.value = part.total
    more.value = ''
  } catch (error) {
    if (reading !== mine || isAbortError(error)) return
    if (!(error instanceof PrksApiError)) noteFinalPrksTransportFailure(error)
    more.value = 'failed'
    return
  }
  await nextTick()
  root.value?.querySelectorAll<HTMLElement>('.search-note__open')[next]?.focus()
}
</script>

<template>
  <section ref="root" data-search-notes :aria-label="t('search.tabs.notes')">
    <PrksState v-if="phase === 'loading'" kind="loading" :message="t('common.status.loading')" />
    <PrksState v-else-if="phase === 'unavailable'" kind="empty" :message="t('search.notes.unavailable')" />
    <PrksState v-else-if="phase === 'failed'" kind="error" :message="t('search.notes.loadFailed')">
      <PrksButton size="sm" @click="read">{{ t('common.action.retry') }}</PrksButton>
    </PrksState>
    <PrksState v-else-if="!rows.length" kind="empty" :message="t('search.notes.none')" />
    <template v-else>
      <ul class="search-notes">
        <li v-for="each in rows" :key="each.key" class="search-note" :data-prks-found="each.place">
          <a class="search-note__open" :href="each.href">
            <PrksIcon class="search-note__icon" :name="each.icon" />
            <span class="search-note__body">
              <span class="search-note__title"><template v-for="(part, at) in each.title" :key="at"><mark v-if="part.hit">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></span>
              <span class="search-note__kind">{{ each.kind }}</span>
              <span v-if="each.text.length" class="search-note__text"><template v-for="(part, at) in each.text" :key="at"><mark v-if="part.hit">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></span>
            </span>
          </a>
        </li>
      </ul>
      <div v-if="found.total > rows.length">
        <PrksButton size="sm" :busy="more === 'busy'" :busy-label="t('common.status.loading')" data-search-notes-more @click="onMore">{{ t('search.notes.more') }}</PrksButton>
        <PrksInlineMessage v-if="more === 'failed'" tone="error" status>{{ t('search.notes.moreFailed') }}</PrksInlineMessage>
      </div>
    </template>
  </section>
</template>

<style scoped>
.search-notes { margin: 0; padding: 0; list-style: none; }
.search-note { border-bottom: 1px solid var(--border); }
.search-note:first-child { border-top: 1px solid var(--border); }
.search-note__open {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: var(--space-md);
  padding: var(--space-md) 0;
  color: var(--text-primary);
  text-decoration: none;
  overflow-wrap: anywhere;
}
.search-note__icon { width: 18px; height: 18px; margin-top: 2px; color: var(--text-secondary); }
.search-note__body { display: grid; gap: var(--space-xs); }
.search-note__title { font-weight: 600; }
.search-note__open:hover .search-note__title { text-decoration: underline; }
.search-note__kind { color: var(--text-secondary); font-size: var(--text-sm); }
.search-note__text { max-width: 75ch; }
.search-note mark { color: inherit; background: var(--search-mark); }
</style>
