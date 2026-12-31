<script setup lang="ts">
import { computed, ref } from 'vue'
import PrksDocType from '../../components/PrksDocType.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import PrksWorkBrowseControls from '../../components/PrksWorkBrowseControls.vue'
import { FILE_TYPES_LINK, navLinkLabel } from '../../app-shell/catalog'
import PrksCollectionFilter from '../../components/PrksCollectionFilter.vue'
import { useCollectionFilter } from '../../components/use-collection-filter'
import type { KeptFilter } from '../../route-surface/kept-filter'
import PrksWorkCard from '../../components/PrksWorkCard.vue'
import PrksWorkList from '../../components/PrksWorkList.vue'
import { useWorkSort } from '../../components/work-sort'
import { WORK_FORMAT_ICONS } from '../../domain/work-format'
import { t } from '../../i18n'
import { useWorkCardCollection } from '../../components/use-work-card-collection'
import { workCardCollectionFingerprint, workCardId, workCardThumbOptions } from '../../components/work-card'
import { searchHref, typeFileCountLabel, type TypeDetailProjection } from './projection'

const props = defineProps<{
  projection: TypeDetailProjection
  kept?: KeptFilter
}>()

const offlineCached = computed(() => props.projection.offlineCached === true)
const rows = computed(() => props.projection.rows)
const sorted = useWorkSort('type', rows)
const { query, matching } = useCollectionFilter(rows, () => props.projection.format ?? props.projection.docType, props.kept)
const collectionClass = computed(() => {
  void props.projection.generation
  const fn = window.prksWorkBrowseCollectionClass
  // i18n-exempt: CSS classes
  return typeof fn === 'function' ? fn('types-page__detail-grid') : 'card-grid types-page__detail-grid'
})

const rootEl = ref<HTMLElement | null>(null)

useWorkCardCollection(rootEl, {
  initWhen: () => !offlineCached.value,
  source: () =>
    workCardCollectionFingerprint(rows.value, { suppressThumbnail: offlineCached.value }),
})
</script>

<template>
  <div ref="rootEl" class="types-page types-page--detail" data-prks-types-detail>
    <div class="prks-page-header page-header prks-work-browse-header">
      <a class="types-page__index-link route-sidebar__link" href="#/types" data-prks-route="#/types" data-prks-middleclick-nav="1">
        <PrksIcon name="library" size="nav" />{{ navLinkLabel(FILE_TYPES_LINK) }}
      </a>
      <div class="page-header__title-row">
        <div class="prks-work-browse-header__heading">
          <h1 class="prks-page-title">{{ t('types.files') }}</h1>
          <span v-if="projection.format" class="types-page__format"><PrksIcon :name="WORK_FORMAT_ICONS[projection.format]" size="nav" />{{ projection.label }}</span>
          <PrksDocType v-else :type="projection.docType" />
          <PrksScopeLine :text="typeFileCountLabel(rows.length)" />
        </div>
        <div class="page-header__actions">
          <a class="types-page__search-link" :href="searchHref(projection)" data-prks-middleclick-nav="1"><PrksIcon name="search" size="nav" />{{ t('types.inSearch') }}</a>
          <PrksWorkBrowseControls mode-id="prks-work-browse-mode-types" sort-list="type" :count="rows.length" :generation="projection.generation" />
        </div>
      </div>
    </div>
    <PrksCollectionFilter v-model="query" :collection="rootEl" :total="rows.length" :shown="matching?.size" />
    <div :class="collectionClass">
      <p v-if="!rows.length" class="tags-page__empty types-page__empty">{{ t(projection.format ? 'types.emptyFormat' : 'types.emptyType') }}</p>
      <PrksWorkList v-slot="{ row: work }" :rows="sorted" :matching="matching" :scope="`${projection.format ?? projection.docType} ${query}`" :row-key="workCardId" :suppress-thumbs="offlineCached">
        <PrksWorkCard :work="work" :options="workCardThumbOptions(offlineCached, { hideDocTypeBadge: !projection.format })" />
      </PrksWorkList>
    </div>
  </div>
</template>
