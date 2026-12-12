<script setup lang="ts">
import { t } from '../../i18n'
import { computed, inject, ref } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import { useResearchIndexList } from '../../research-index/useResearchIndexList'
import { positionIntentsKey } from './intents'
import { filterPositionIndexItems, normalizePositionSearchQuery } from './match'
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
const searchInput = ref<HTMLInputElement | null>(null)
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
} = useResearchIndexList({
  icon: 'flag',
  scopeLabel: computed(() => t('positions.index.title')),
  filter: filterPositionIndexItems,
  normalizeQuery: normalizePositionSearchQuery,
  items: computed(() => props.projection.items),
  unavailable,
  generation: computed(() => props.projection.generation),
  rootEl,
  titleIconHost,
  searchInput,
})

function onCreate(): void {
  void intents?.create()
}
</script>

<template>
  <div ref="rootEl" data-prks-positions-index-view>
    <template v-if="unavailable">
      <div class="prks-page-header page-header">
        <h2 class="prks-page-title">{{ t('positions.index.unavailable') }}</h2>
      </div>
      <PrksInlineMessage data-prks-role="offline-unavailable">
        {{ t('common.offline.listNotCached') }}
      </PrksInlineMessage>
    </template>
    <template v-else>
      <div class="prks-page-header page-header">
        <div class="page-header__title-row">
          <h2 class="prks-page-title">
            <span ref="titleIconHost" aria-hidden="true"></span>
            {{ t('positions.index.title') }}
          </h2>
          <div class="page-header__actions">
            <PrksButton icon="plus" id="prks-position-new" :data-prks-role="MUTATION_ROLE" @click="onCreate">
              {{ t('positions.index.new') }}
            </PrksButton>
          </div>
        </div>
        <PrksScopeLine v-bind="scopeLine" />
      </div>
      <div v-if="showToolbar" class="prks-toolbar prks-research-index__toolbar">
        <input
          id="prks-position-search"
          ref="searchInput"
          v-model="searchQuery"
          type="search"
          class="prks-input"
          autocomplete="off"
          :placeholder="t('positions.index.search')"
          :aria-label="t('positions.index.search')"
        >
      </div>
      <div id="prks-position-rows" class="list-view prks-research-index">
        <template v-if="filtered.length">
          <PositionRow
            v-for="item in filtered"
            :key="item.id"
            :item="item"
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
