<script setup lang="ts">
import { t } from '../../i18n'
import I18nText from '../../i18n/I18nText'
import { computed, inject, ref } from 'vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import { useResearchIndexList } from '../../research-index/useResearchIndexList'
import { CONCEPT_INDEX_FILTER_KEY } from '../stored-filter'
import ConceptRow from './ConceptRow.vue'
import { conceptIntentsKey } from './intents'
import { filterConceptIndexItems } from './match'
import type { ConceptIndexProjection } from './projection'

const MUTATION_ROLE = 'concept-mutation-control'

const props = defineProps<{
  projection: ConceptIndexProjection
}>()

const intents = inject(conceptIntentsKey)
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
  filterKey: CONCEPT_INDEX_FILTER_KEY,
  items: computed(() => props.projection.items),
  unavailable,
  generation: computed(() => props.projection.generation),
  filter: filterConceptIndexItems,
  icon: 'network',
  rootEl,
  titleIconHost,
})

function onCreate(): void {
  void intents?.create()
}
</script>

<template>
  <div ref="rootEl" class="prks-research-directory" data-prks-concepts-index-view>
    <template v-if="unavailable">
      <div class="prks-page-header page-header">
        <h2 class="prks-page-title">{{ t('concepts.index.unavailable') }}</h2>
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
            {{ t('concepts.index.title') }}
          </h2>
          <PrksScopeLine v-if="showToolbar" v-bind="scopeLine" />
        </div>
        <div class="page-header__actions">
          <PrksButton icon="plus" :compact-label="t('concepts.index.new')" :variant="showToolbar ? 'primary' : 'secondary'" id="prks-concept-new" :data-prks-role="MUTATION_ROLE" @click="onCreate" />
        </div>
        <div v-if="showToolbar" class="prks-directory-header__tools">
          <PrksNameFilter
            v-model="searchQuery"
            input-id="prks-concept-search"
            :placeholder="t('concepts.index.search')"
            :label="t('concepts.index.search')"
            @submit="openSingleMatch"
          />
        </div>
      </div>
      <div id="prks-concept-rows" class="list-view prks-research-index">
        <template v-if="filtered.length">
          <ConceptRow
            v-for="item in filtered"
            :key="item.id"
            :item="item"
            :query="searchQuery"
            :icon-html="rowIconHtml"
          />
        </template>
        <div v-else-if="showEmptyData" class="prks-research-index__empty">
          <p class="meta-row">{{ t('concepts.index.empty') }}</p>
          <p>
            <PrksButton icon="plus" id="prks-concept-new-empty" :data-prks-role="MUTATION_ROLE" @click="onCreate">
              {{ t('concepts.index.new') }}
            </PrksButton>
          </p>
          <I18nText tag="p" class="meta-row prks-research-index__empty-hint" keypath="concepts.index.autoHint">
            <template #syntax><code>[[concept:Name]]</code></template>
          </I18nText>
        </div>
        <div v-else-if="showSearchEmpty" class="prks-research-index__empty">
          <p class="meta-row">{{ t('concepts.index.noMatch', { query: normalizedQuery }) }}</p>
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
