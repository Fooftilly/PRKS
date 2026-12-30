<script setup lang="ts">
import { computed, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksCollectionFilter from '../../components/PrksCollectionFilter.vue'
import { useCollectionFilter } from '../../components/use-collection-filter'
import type { KeptFilter } from '../../route-surface/kept-filter'
import PrksState from '../../components/PrksState.vue'
import PrksWorkCard from '../../components/PrksWorkCard.vue'
import PrksWorkList from '../../components/PrksWorkList.vue'
import { useWorkSort } from '../../components/work-sort'
import { useWorkCardCollection } from '../../components/use-work-card-collection'
import { workCardCollectionFingerprint, workCardId } from '../../components/work-card'
import { t } from '../../i18n'
import FolderSubfolders from '../folder-detail/FolderSubfolders.vue'
import { foundPlace } from './found-place'
import { searchMatches } from './result-matches'
import SearchMatches from './SearchMatches.vue'
import { searchResultSubtitle } from './search-result-subtitle'
import type { SearchResultsProjection } from './types'

const props = defineProps<{
  projection: SearchResultsProjection
  /** The free text of the search, to mark it in a result. */
  words?: string
  filterScope?: string
  sortList: 'search' | 'savedView'
  kept?: KeptFilter
  retrying?: boolean
}>()
defineEmits<{ retry: [] }>()

const collectionEl = ref<HTMLElement | null>(null)
const rows = computed(() => props.projection.rows)
const sorted = useWorkSort(props.sortList, rows)
const { query, matching } = useCollectionFilter(rows, () => props.filterScope, props.kept)
const matches = computed(() => new Map(rows.value.flatMap((work) => {
  const found = searchMatches(work, props.words ?? '')
  return found.length ? [[work, found] as const] : []
})))
const collectionClass = computed(() => {
  void props.projection.generation
  const fn = window.prksWorkBrowseCollectionClass
  return typeof fn === 'function' ? fn() : 'card-grid'
})

useWorkCardCollection(collectionEl, {
  source: () => workCardCollectionFingerprint(rows.value),
})
</script>

<template>
  <PrksState v-if="projection.failure" kind="error" :message="projection.failure.message()" data-prks-search-failed>
    <PrksButton
      v-if="projection.failure.canRetry"
      class="search-retry"
      icon="rotate-ccw"
      :busy="retrying"
      :busy-label="t('common.status.loading')"
      @click="$emit('retry')"
    >{{ t('common.action.retry') }}</PrksButton>
  </PrksState>
  <template v-if="projection.folders.length">
    <FolderSubfolders :children="projection.folders" :heading="t('search.folders')" />
    <div class="prks-page-header page-header"><h2>{{ t('folders.detail.files') }}</h2></div>
  </template>
  <PrksCollectionFilter
    v-if="filterScope && !projection.failure"
    v-model="query"
    :collection="collectionEl"
    :total="rows.length"
    :shown="matching?.size"
  />
  <div ref="collectionEl" :class="collectionClass" data-prks-search-results>
    <slot v-if="!rows.length && !projection.failure" name="empty">
      <PrksInlineMessage>{{ projection.emptyMessage() }}</PrksInlineMessage>
    </slot>
    <PrksWorkList v-slot="{ row: work }" :rows="sorted" :matching="matching" :scope="query" :row-key="workCardId">
      <PrksWorkCard :work="work" :options="{ subtitle: searchResultSubtitle(work), found: foundPlace(work, words ?? '') }">
        <template v-if="matches.get(work)" #context>
          <SearchMatches :matches="matches.get(work)!" />
        </template>
      </PrksWorkCard>
    </PrksWorkList>
  </div>
</template>

<style scoped>
@media (max-width: 900px), (any-pointer: coarse) {
  .search-retry { min-height: 44px; }
}
</style>
