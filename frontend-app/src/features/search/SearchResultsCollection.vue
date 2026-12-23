<script setup lang="ts">
import { computed, ref } from 'vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksCollectionFilter from '../../components/PrksCollectionFilter.vue'
import { useCollectionFilter } from '../../components/use-collection-filter'
import type { KeptFilter } from '../../route-surface/kept-filter'
import PrksWorkCard from '../../components/PrksWorkCard.vue'
import { useWorkCardCollection } from '../../components/use-work-card-collection'
import { workCardCollectionFingerprint } from '../../components/work-card'
import { searchResultSubtitle } from './search-result-subtitle'
import type { SearchResultsProjection } from './types'

const props = defineProps<{
  projection: SearchResultsProjection
  filterScope?: string
  kept?: KeptFilter
}>()

const collectionEl = ref<HTMLElement | null>(null)
const rows = computed(() => props.projection.rows)
const { query, matching } = useCollectionFilter(rows, () => props.filterScope, props.kept)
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
  <PrksCollectionFilter
    v-if="filterScope"
    v-model="query"
    :collection="collectionEl"
    :total="rows.length"
    :shown="matching?.size"
  />
  <div ref="collectionEl" :class="collectionClass" data-prks-search-results>
    <PrksInlineMessage v-if="!rows.length">{{ projection.emptyMessage() }}</PrksInlineMessage>
    <PrksWorkCard
      v-for="work in rows"
      v-show="!matching || matching.has(work)"
      :key="String(work.id ?? '')"
      :work="work"
      :options="{ subtitle: searchResultSubtitle(work) }"
    />
  </div>
</template>
