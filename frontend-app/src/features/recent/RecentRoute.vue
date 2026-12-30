<script setup lang="ts">
import { computed, ref } from 'vue'
import { newDomId } from '../../components/dom-id'
import PrksWorkBrowseControls from '../../components/PrksWorkBrowseControls.vue'
import PrksListHeader from '../../components/PrksListHeader.vue'
import { RECENT_LINK } from '../../app-shell/catalog'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import { focusFirstCard, useCollectionFilter } from '../../components/use-collection-filter'
import type { KeptFilter } from '../../route-surface/kept-filter'
import PrksEmptyLibrary from '../../components/PrksEmptyLibrary.vue'
import { useLibraryEmpty } from '../../components/use-library-empty'
import PrksWorkCard from '../../components/PrksWorkCard.vue'
import PrksWorkList from '../../components/PrksWorkList.vue'
import { useWorkSort } from '../../components/work-sort'
import { t } from '../../i18n'
import { useWorkCardCollection } from '../../components/use-work-card-collection'
import { workCardCollectionFingerprint, workCardId, workCardThumbOptions } from '../../components/work-card'
import { recentOpenedContext, type RecentProjection } from './projection'

const props = defineProps<{
  projection: RecentProjection
  kept?: KeptFilter
}>()

const offlineCached = computed(() => props.projection.offlineCached === true)
const rows = computed(() => props.projection.rows)
const libraryEmpty = useLibraryEmpty(() => !rows.value.length, () => rows.value)
const sorted = useWorkSort('recent', rows)
const { query, matching } = useCollectionFilter(rows, () => 'recent', props.kept)
const collectionClass = computed(() => {
  void props.projection.generation
  const fn = window.prksWorkBrowseCollectionClass
  return typeof fn === 'function' ? fn() : 'card-grid'
})

const filterId = newDomId()
const rootEl = ref<HTMLElement | null>(null)

useWorkCardCollection(rootEl, {
  initWhen: () => !offlineCached.value,
  source: () =>
    workCardCollectionFingerprint(rows.value, { suppressThumbnail: offlineCached.value }),
})
</script>

<template>
  <div ref="rootEl" data-prks-recent-view :class="{ 'recent--empty': !rows.length }">
    <PrksListHeader :link="RECENT_LINK" wide-actions>
      <template v-if="rows.length" #count>
        <PrksScopeLine :shown="matching?.size" :total="rows.length" :filter="query" />
      </template>
      <template v-if="rows.length > 1 || query" #search>
        <PrksNameFilter
          v-model="query"
          :input-id="filterId"
          :label="t('components.workCard.filter')"
          :placeholder="t('components.workCard.filter')"
          @submit="query.trim() && focusFirstCard(rootEl)"
        />
      </template>
      <template #actions>
        <PrksWorkBrowseControls mode-id="prks-work-browse-mode-recent" sort-list="recent" :count="rows.length" :generation="projection.generation" />
      </template>
    </PrksListHeader>
    <PrksInlineMessage v-if="rows.length && matching?.size === 0">{{ t('folders.recent.noMatch') }}</PrksInlineMessage>
    <div :class="collectionClass">
      <PrksWorkList v-slot="{ row: work }" :rows="sorted" :matching="matching" :scope="query" :row-key="workCardId" :suppress-thumbs="offlineCached">
        <PrksWorkCard :work="work" :options="workCardThumbOptions(offlineCached, recentOpenedContext(work.last_opened_at))" />
      </PrksWorkList>
      <PrksEmptyLibrary v-if="libraryEmpty" />
      <div v-else-if="libraryEmpty === false && !rows.length" class="recent-empty">
        <p class="prks-inline-message">{{ t('recent.empty') }}</p>
        <a href="#/folders" class="prks-btn prks-btn--secondary">
          <PrksIcon name="folder" size="nav" />
          {{ t('recent.browse') }}
        </a>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* Keep the selection and display hosts mounted for the next snapshot. */
.recent--empty :deep(.page-header__actions) {
  display: none;
}
.recent-empty {
  grid-column: 1 / -1;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-sm);
  padding-block: var(--space-md);
}
.recent-empty .prks-inline-message { margin: 0; }
.recent-empty .prks-btn { text-decoration: none; }
@media (max-width: 900px), (any-pointer: coarse) {
  .recent-empty .prks-btn { min-height: 44px; }
}
</style>
