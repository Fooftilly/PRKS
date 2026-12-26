<script setup lang="ts">
import { t } from '../../i18n'
import { computed, inject, ref } from 'vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import { useResearchIndexList } from '../../research-index/useResearchIndexList'
import { POSITION_INDEX_FILTER_KEY } from '../stored-filter'
import { positionIntentsKey } from './intents'
import { filterPositionIndexItems } from './match'
import PositionRow from './PositionRow.vue'
import type { PositionIndexProjection } from './projection'

const MUTATION_ROLE = 'position-mutation-control'

const props = defineProps<{
  projection: PositionIndexProjection
}>()

const intents = inject(positionIntentsKey)
const unavailable = computed(() => props.projection.availability === 'unavailable')
const rootEl = ref<HTMLElement | null>(null)
const titleIconHost = ref<HTMLElement | null>(null)
const {
  searchQuery,
  filtered,
  normalizedQuery,
  showToolbar,
  showEmptyData,
  showSearchEmpty,
  rowIconHtml,
  scopeLine,
  clearSearch,
  openSingleMatch,
} = useResearchIndexList({
  filterKey: POSITION_INDEX_FILTER_KEY,
  icon: 'flag',
  filter: filterPositionIndexItems,
  items: computed(() => props.projection.items),
  unavailable,
  generation: computed(() => props.projection.generation),
  rootEl,
  titleIconHost,
})

function onCreate(): void {
  void intents?.create()
}
</script>

<template>
  <div ref="rootEl" class="prks-research-directory" data-prks-positions-index-view>
    <template v-if="unavailable">
      <div class="prks-page-header page-header">
        <h2 class="prks-page-title">{{ t('positions.index.unavailable') }}</h2>
      </div>
      <PrksInlineMessage data-prks-role="offline-unavailable">
        {{ t('common.offline.listNotCached') }}
      </PrksInlineMessage>
    </template>
    <template v-else>
      <div class="prks-page-header page-header prks-directory-header">
        <div class="page-header__title-row">
          <h2 class="prks-page-title">
            <span ref="titleIconHost" aria-hidden="true"></span>
            {{ t('positions.index.title') }}
          </h2>
          <PrksScopeLine v-if="showToolbar" v-bind="scopeLine" />
        </div>
        <div class="page-header__actions">
          <PrksButton icon="plus" :compact-label="t('positions.index.new')" :variant="showToolbar ? 'primary' : 'secondary'" id="prks-position-new" :data-prks-role="MUTATION_ROLE" @click="onCreate" />
        </div>
        <div v-if="showToolbar" class="prks-directory-header__tools">
          <PrksNameFilter
            v-model="searchQuery"
            input-id="prks-position-search"
            :placeholder="t('positions.index.search')"
            :label="t('positions.index.search')"
            @submit="openSingleMatch"
          />
        </div>
      </div>
      <div id="prks-position-rows" class="list-view prks-research-index">
        <template v-if="filtered.length">
          <PositionRow
            v-for="item in filtered"
            :key="item.id"
            :item="item"
            :query="searchQuery"
            :icon-html="rowIconHtml"
          />
        </template>
        <div v-else-if="showEmptyData" class="prks-research-index__empty">
          <p class="meta-row">{{ t('positions.index.empty') }}</p>
          <p>
            <PrksButton icon="plus" id="prks-position-new-empty" :data-prks-role="MUTATION_ROLE" @click="onCreate">
              {{ t('positions.index.new') }}
            </PrksButton>
          </p>
        </div>
        <div v-else-if="showSearchEmpty" class="prks-research-index__empty">
          <p class="meta-row">{{ t('positions.index.noMatch', { query: normalizedQuery }) }}</p>
          <p>
            <PrksButton variant="ghost" size="sm" data-research-search-clear @click="clearSearch">
              {{ t('common.clearSearch') }}
            </PrksButton>
          </p>
        </div>
      </div>
    </template>
  </div>
</template>
