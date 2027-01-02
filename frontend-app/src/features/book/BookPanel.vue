<script setup lang="ts">
/** Beside the text of a book: its contents, or what the search finds in it. */
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import { newDomId } from '../../components/dom-id'
import { t } from '../../i18n'
import type { Book, Target } from './package'
import { MOST_HITS, type Hit } from './search'

const props = defineProps<{
  mode: 'contents' | 'search'
  book: Book
  /** The entry of the contents that the reader stands in, or -1. */
  chapter: number
  /** The book has the numbers of printed pages. */
  paged: boolean
  /** Goes to a printed page. False when the book has none with this name. */
  toPage: (name: string) => Promise<boolean>
  hits: readonly Hit[]
  searching: boolean
  /** What the hits are for. */
  found: string
  chosen: Hit | null
}>()
const emit = defineEmits<{ go: [place: Target]; hit: [hit: Hit]; search: [words: string]; close: [] }>()

const isText = props.book.format !== 'epub'
const searchName = computed(() => t(isText ? 'book.searchText' : 'book.search'))
const root = ref<HTMLElement | null>(null)
const searchId = newDomId()
const pageId = newDomId()
const words = ref(props.found)
const page = ref('')
const noPage = ref(false)
const seeking = ref(false)
watch(page, () => { noPage.value = false })

/** The contents of some books start below the first level. */
const top = computed(() => Math.min(...props.book.contents.map(({ level }) => level)))
/** One heading for the hits that follow each other in one chapter. */
const rows = computed(() => props.hits.map((hit, index) => ({ hit, first: !index || hit.chapter !== props.hits[index - 1]!.chapter })))
const status = computed(() => {
  if (!props.found.trim() || (props.searching && !props.hits.length)) return props.searching ? t('book.searching') : ''
  if (props.hits.length >= MOST_HITS) return t('book.manyHits', { count: MOST_HITS })
  return props.hits.length ? t('book.hits', { count: props.hits.length }) : t('common.noResults')
})

let timer = 0
watch(words, (now) => {
  window.clearTimeout(timer)
  timer = window.setTimeout(() => { if (now !== props.found) emit('search', now) }, 250)
})
watch(() => props.found, (now) => { if (!words.value) words.value = now })
function next(): void {
  if (words.value !== props.found) {
    emit('search', words.value)
    return
  }
  const hit = props.hits[(props.hits.indexOf(props.chosen!) + 1) % props.hits.length]
  if (hit) emit('hit', hit)
}
async function goToPage(): Promise<void> {
  const wanted = page.value
  if (!wanted.trim() || seeking.value) return
  seeking.value = true
  const there = await props.toPage(wanted).finally(() => { seeking.value = false })
  if (page.value === wanted) noPage.value = !there
}

async function focus(): Promise<void> {
  await nextTick()
  const field = root.value?.querySelector<HTMLElement>(props.mode === 'search' ? 'input[type="search"]' : '[aria-current], button')
  field?.focus()
  if (props.mode === 'contents') field?.scrollIntoView({ block: 'center' })
}
onMounted(focus)
watch(() => props.mode, focus)
defineExpose({ focus })
</script>

<template>
  <section ref="root" class="book-panel" :aria-label="mode === 'search' ? searchName : t('book.contents')" :data-book-panel="mode" @keydown.esc="emit('close')">
    <header class="book-panel__head">
      <h2 class="book-panel__title">{{ mode === 'search' ? searchName : t('book.contents') }}</h2>
      <PrksButton icon="x" size="sm" :compact-label="t('common.action.close')" @click="emit('close')" />
    </header>
    <template v-if="mode === 'search'">
      <PrksNameFilter v-model="words" :input-id="searchId" :label="searchName" :placeholder="searchName" @submit="next" />
      <p class="book-panel__status" role="status" data-book-hits>{{ status }}</p>
      <ul class="book-panel__list">
        <li v-for="{ hit, first } in rows" :key="`${hit.section} ${hit.start}`">
          <h3 v-if="first && hit.chapter" class="book-panel__chapter" dir="auto">{{ hit.chapter }}</h3>
          <button type="button" class="book-panel__row" :aria-current="hit === chosen ? 'true' : undefined" data-book-hit dir="auto" @click="emit('hit', hit)">{{ hit.before }}<mark>{{ hit.words }}</mark>{{ hit.after }}</button>
        </li>
      </ul>
    </template>
    <template v-else>
      <form v-if="paged" class="book-panel__page" @submit.prevent="goToPage">
        <label :for="pageId">{{ t('book.goToPage') }}</label>
        <input :id="pageId" v-model="page" class="prks-input" autocomplete="off" maxlength="40" :aria-invalid="noPage ? 'true' : undefined" :aria-describedby="noPage ? `${pageId}-no` : undefined">
        <PrksButton size="sm" type="submit">{{ t('book.go') }}</PrksButton>
        <p v-if="noPage" :id="`${pageId}-no`" class="book-panel__wrong" role="alert">{{ t('book.noPage') }}</p>
        <p class="book-panel__status" role="status">{{ seeking ? t('book.searching') : '' }}</p>
      </form>
      <p v-else-if="!isText" class="book-panel__status" data-no-pages>{{ t('book.noPages') }}</p>
      <ul v-if="book.contents.length" class="book-panel__list">
        <li v-for="(entry, index) in book.contents" :key="index">
          <button
            type="button" class="book-panel__row" :class="`book-panel__row--${Math.min(entry.level - top, 4)}`"
            :aria-current="index === chapter ? 'true' : undefined" data-book-entry dir="auto" @click="emit('go', entry)"
          >{{ entry.label }}</button>
        </li>
      </ul>
      <p v-else class="book-panel__status">{{ t(isText ? 'book.noHeadings' : 'book.noContents') }}</p>
    </template>
  </section>
</template>

<style scoped>
.book-panel { display: flex; flex-direction: column; gap: var(--space-sm); box-sizing: border-box; height: 100%; min-height: 0; padding: var(--space-sm); }
.book-panel__head { display: flex; flex: none; align-items: center; justify-content: space-between; }
.book-panel__title { margin: 0; font-size: var(--text-md); font-weight: var(--weight-semibold); }
.book-panel__status { flex: none; margin: 0; color: var(--text-secondary); font-size: var(--text-sm); }
.book-panel__status:empty { display: none; }
.book-panel__list { flex: 1 1 0; min-height: 0; margin: 0; padding: 0; overflow-y: auto; list-style: none; }
.book-panel__chapter { margin: var(--space-sm) 0 0; padding: 0 var(--space-sm); color: var(--text-secondary); font-size: var(--text-sm); font-weight: var(--weight-semibold); overflow-wrap: anywhere; }
.book-panel__row { display: block; box-sizing: border-box; width: 100%; min-height: 36px; padding: var(--space-xs) var(--space-sm); border: 0; background: none; color: var(--text-primary); font: inherit; font-size: var(--text-md); text-align: start; overflow-wrap: anywhere; cursor: pointer; }
.book-panel__row--1 { padding-inline-start: calc(var(--space-sm) + 16px); }
.book-panel__row--2 { padding-inline-start: calc(var(--space-sm) + 32px); }
.book-panel__row--3 { padding-inline-start: calc(var(--space-sm) + 48px); }
.book-panel__row--4 { padding-inline-start: calc(var(--space-sm) + 64px); }
.book-panel__row:hover { background: var(--hover-overlay); }
.book-panel__row[aria-current] { background: var(--surface-selected); }
.book-panel__row[data-book-entry][aria-current] { font-weight: 600; }
.book-panel__row:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
.book-panel__page { display: flex; flex: none; flex-wrap: wrap; align-items: center; gap: var(--space-xs) var(--space-sm); margin: 0; font-size: var(--text-sm); }
.book-panel__page .prks-input { flex: 0 1 6rem; width: 6rem; min-width: 0; }
.book-panel__wrong { flex: 1 1 100%; margin: 0; color: var(--text-danger); }
@media (max-width: 900px), (any-pointer: coarse) {
  .book-panel__row { min-height: 44px; }
}
</style>
