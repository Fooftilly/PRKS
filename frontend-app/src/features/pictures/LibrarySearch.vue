<script setup lang="ts">
/** Finds words in the text that the library has of the pages. PRKS stores none of it. */
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue'
import { requestFailureText } from '../../api/failure-text'
import { PrksApiError } from '../../api/http'
import { searchLibrary, type LibraryHit, type LibraryHits, type PicturePage } from '../../api/pictures'
import PrksButton from '../../components/PrksButton.vue'
import { newDomId } from '../../components/dom-id'
import { useConnected } from '../../components/use-connected'
import { t, type LiveText } from '../../i18n'

const props = defineProps<{ workId: string; pages: readonly PicturePage[] }>()
const emit = defineEmits<{ show: [hit: LibraryHit]; forget: [] }>()

const headingId = newDomId()
const fieldId = newDomId()
const hintId = newDomId()
const connected = useConnected()
const words = ref('')
const asking = ref(false)
const found = shallowRef<LibraryHits | null>(null)
const problem = shallowRef<LiveText | null>(null)
const chosen = shallowRef<LibraryHit | null>(null)
let question = new AbortController()

const numbers = computed(() => new Map(props.pages.map((page, at) => [page.asset_id, at + 1])))
const hits = computed(() => (found.value?.hits ?? []).filter((hit) => numbers.value.has(hit.asset_id)))

async function look(): Promise<void> {
  const typed = words.value.trim()
  if (!typed) return
  question.abort()
  question = new AbortController()
  const { signal } = question
  asking.value = true
  problem.value = chosen.value = null
  emit('forget')
  try {
    const answer = await searchLibrary(props.workId, typed, signal)
    if (!signal.aborted) found.value = answer
  } catch (error) {
    if (signal.aborted) return
    found.value = null
    problem.value = error instanceof PrksApiError && error.code === 'IIIF_UNAVAILABLE'
      ? () => t('pictures.library.silent') : requestFailureText(error, () => t('common.requestFailed'))
  } finally {
    if (!signal.aborted) asking.value = false
  }
}
function show(hit: LibraryHit): void {
  chosen.value = hit
  emit('show', hit)
}
onBeforeUnmount(() => question.abort())
</script>

<template>
  <section class="library-search" :aria-labelledby="headingId" data-library-search>
    <h2 :id="headingId" class="library-search__heading">{{ t('pictures.library.search') }}</h2>
    <form class="library-search__form" role="search" @submit.prevent="look">
      <label :for="fieldId" class="prks-sr-only">{{ t('pictures.library.words') }}</label>
      <input :id="fieldId" v-model="words" type="search" class="prks-input" maxlength="200" autocomplete="off" dir="auto" :placeholder="t('pictures.library.words')" :aria-describedby="hintId">
      <PrksButton size="sm" type="submit" icon="search" :busy="asking" :disabled="!connected">{{ t('pictures.library.find') }}</PrksButton>
    </form>
    <p :id="hintId" class="prks-field__help">{{ t('pictures.library.searchHint') }}</p>
    <p v-if="problem" class="prks-status prks-status--danger" role="alert">{{ problem() }}</p>
    <div v-else role="status">
      <p v-if="found && !hits.length" class="meta-row">{{ t('pictures.library.nothing') }}</p>
      <p v-else-if="found" class="meta-row">{{ found.more ? t('pictures.library.more', { count: hits.length }) : t('pictures.library.hits', { count: hits.length }) }}</p>
    </div>
    <ol v-if="hits.length" class="library-search__hits">
      <li v-for="(hit, at) in hits" :key="at">
        <button type="button" class="library-search__hit" :aria-current="hit === chosen ? 'true' : undefined" @click="show(hit)">
          <span class="library-search__page">{{ t('pictures.library.page', { page: numbers.get(hit.asset_id) ?? 0 }) }}</span>
          <span dir="auto">{{ hit.before }}<mark>{{ hit.match }}</mark>{{ hit.after }}</span>
        </button>
      </li>
    </ol>
  </section>
</template>

<style scoped>
.library-search { display: grid; gap: var(--space-sm); }
.library-search p { margin: 0; }
.library-search__heading { margin: 0; font-size: var(--text-md); font-weight: var(--weight-semibold); }
.library-search__form { display: flex; gap: var(--space-xs); }
.library-search__form > input { flex: 1 1 0; min-width: 0; }
.library-search__hits { max-height: 20rem; margin: 0; padding: 0; overflow-y: auto; border: 1px solid var(--border); list-style: none; }
.library-search__hits > li + li { border-block-start: 1px solid var(--border); }
.library-search__hit { display: grid; width: 100%; padding: var(--space-xs) var(--space-sm); border: 0; background: none; color: var(--text-primary); font: inherit; font-size: var(--text-sm); text-align: start; overflow-wrap: anywhere; cursor: pointer; }
.library-search__hit:hover { background: var(--hover-overlay); }
.library-search__hit[aria-current] { background: var(--surface-selected); }
.library-search__hit:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
.library-search__page { color: var(--text-secondary); }
mark { background: var(--note-mark); color: var(--text-primary); }
@media (max-width: 900px), (any-pointer: coarse) {
  .library-search__hit, .library-search__form > input, .library-search__form > :deep(.prks-btn) { min-height: 44px; }
}
</style>
