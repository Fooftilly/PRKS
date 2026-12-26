<script setup lang="ts">
import { computed, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksCollectionFilter from '../../components/PrksCollectionFilter.vue'
import { useCollectionFilter } from '../../components/use-collection-filter'
import type { KeptFilter } from '../../route-surface/kept-filter'
import PrksState from '../../components/PrksState.vue'
import PrksWorkCard from '../../components/PrksWorkCard.vue'
import { useWorkCardCollection } from '../../components/use-work-card-collection'
import { workCardCollectionFingerprint } from '../../components/work-card'
import { t } from '../../i18n'
import { searchResultSubtitle } from './search-result-subtitle'
import type { SearchResultsProjection } from './types'

const props = defineProps<{
  projection: SearchResultsProjection
  filterScope?: string
  kept?: KeptFilter
  retrying?: boolean
}>()
defineEmits<{ retry: [] }>()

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
  <PrksCollectionFilter
    v-else-if="filterScope"
    v-model="query"
    :collection="collectionEl"
    :total="rows.length"
    :shown="matching?.size"
  />
  <div ref="collectionEl" :class="collectionClass" data-prks-search-results>
    <PrksInlineMessage v-if="!rows.length && !projection.failure">{{ projection.emptyMessage() }}</PrksInlineMessage>
    <PrksWorkCard
      v-for="work in rows"
      v-show="!matching || matching.has(work)"
      :key="String(work.id ?? '')"
      :work="work"
      :options="{ subtitle: searchResultSubtitle(work) }"
    />
  </div>
</template>

<style scoped>
@media (max-width: 900px), (any-pointer: coarse) {
  .search-retry { min-height: 44px; }
}
</style>
