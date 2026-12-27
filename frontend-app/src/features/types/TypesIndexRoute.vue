<script setup lang="ts">
import { computed } from 'vue'
import PrksDocType from '../../components/PrksDocType.vue'
import PrksEmptyLibrary from '../../components/PrksEmptyLibrary.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import { t } from '../../i18n'
import { typeFileCountLabel, typeDetailHref, type TypesIndexProjection } from './projection'

const props = defineProps<{
  projection: TypesIndexProjection
}>()

const rows = computed(() => props.projection.rows)
const totalFiles = computed(() => rows.value.reduce((total, row) => total + row.count, 0))
const chevron = computed(() => window.prksIcon?.('chevronRight', { size: 'sm' }) ?? '→')
</script>

<template>
  <div class="types-page" data-prks-types-index>
    <div class="prks-page-header page-header">
      <div class="page-header__title-row">
        <h1 class="prks-page-title"><PrksIcon name="library" size="nav" />{{ t('types.title') }}</h1>
        <PrksScopeLine v-if="rows.length" :text="typeFileCountLabel(totalFiles)" />
      </div>
    </div>
    <div class="types-page__list">
      <PrksEmptyLibrary v-if="!rows.length" />
      <a
        v-for="row in rows"
        :key="row.value"
        class="types-page__list-item"
        :href="typeDetailHref(row.value)"
        :data-prks-route="typeDetailHref(row.value)"
        data-prks-middleclick-nav="1"
      >
        <PrksDocType :type="row.value" />
        <span class="meta-row types-page__list-stats">{{ typeFileCountLabel(row.count) }}</span>
        <span class="types-page__list-arrow" aria-hidden="true" v-html="chevron"></span>
      </a>
    </div>
  </div>
</template>
