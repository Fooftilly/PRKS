<script setup lang="ts">
import { computed } from 'vue'
import PrksDocType from '../../components/PrksDocType.vue'
import PrksEmptyLibrary from '../../components/PrksEmptyLibrary.vue'
import PrksListHeader from '../../components/PrksListHeader.vue'
import { FILE_TYPES_LINK } from '../../app-shell/catalog'
import PrksIcon from '../../components/PrksIcon.vue'
import { WORK_FORMAT_ICONS, workFormatLabel } from '../../domain/work-format'
import { formatters, t } from '../../i18n'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import { formatHref, typeFileCountLabel, typeDetailHref, type TypesIndexProjection } from './projection'

const props = defineProps<{
  projection: TypesIndexProjection
}>()

const rows = computed(() => props.projection.rows)
const totalFiles = computed(() => rows.value.reduce((total, row) => total + row.count, 0))
const chevron = computed(() => window.prksIcon?.('chevronRight', { size: 'sm' }) ?? '→')
</script>

<template>
  <div class="types-page" data-prks-types-index>
    <PrksListHeader :link="FILE_TYPES_LINK">
      <template v-if="rows.length" #count><PrksScopeLine :text="typeFileCountLabel(totalFiles)" /></template>
    </PrksListHeader>
    <template v-if="projection.formats.length">
      <h2 class="types-page__group">{{ t('types.madeOf') }}</h2>
      <div class="types-page__formats">
        <a
          v-for="{ value, count } in projection.formats"
          :key="value"
          class="types-page__format-card"
          :href="formatHref(value)"
          :data-prks-route="formatHref(value)"
          data-prks-middleclick-nav="1"
          :aria-label="`${workFormatLabel(value)}, ${typeFileCountLabel(count)}`"
        >
          <PrksIcon :name="WORK_FORMAT_ICONS[value]" size="nav" />
          <span class="types-page__format-name">{{ workFormatLabel(value) }}</span>
          <span class="types-page__list-stats">{{ formatters().number(count) }}</span>
        </a>
      </div>
      <h2 class="types-page__group">{{ t('types.publication') }}</h2>
    </template>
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
