<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import PrksEmptyLibrary from '../../components/PrksEmptyLibrary.vue'
import PrksListHeader from '../../components/PrksListHeader.vue'
import { FILE_TYPES_LINK } from '../../app-shell/catalog'
import PrksScopeLine from '../../components/PrksScopeLine.vue'
import { typeFileCountLabel, typeDetailHref, type TypesIndexProjection, type TypesIndexRow } from './projection'

const props = defineProps<{
  projection: TypesIndexProjection
}>()

const rows = computed(() => props.projection.rows)
const totalFiles = computed(() => rows.value.reduce((total, row) => total + row.count, 0))
const rootEl = ref<HTMLElement | null>(null)
const chevron = computed(() => window.prksIcon?.('chevronRight', { size: 'sm' }) ?? '→')

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function badgeMarkup(row: TypesIndexRow): string {
  const fn = window.prksDocTypeBadgeHtml
  if (typeof fn === 'function') return fn(row.value)
  // i18n-exempt: badge markup around a translated label
  return `<span class="status-badge Planned">${escapeHtml(row.label)}</span>`
}

function paintBadges(): void {
  const root = rootEl.value
  if (!root) return
  root.querySelectorAll<HTMLElement>('[data-prks-type-badge]').forEach((el) => {
    const value = el.getAttribute('data-prks-type-badge') || ''
    const row = rows.value.find((item) => item.value === value)
    el.innerHTML = row ? badgeMarkup(row) : ''
  })
  window.prksRefreshIcons?.(root)
}

onMounted(paintBadges)

watch(
  () => props.projection.generation,
  () => {
    paintBadges()
  },
  { flush: 'post' },
)

watch(rows, () => {
  paintBadges()
}, { flush: 'post' })
</script>

<template>
  <div ref="rootEl" class="types-page" data-prks-types-index>
    <PrksListHeader :link="FILE_TYPES_LINK">
      <template v-if="rows.length" #count><PrksScopeLine :text="typeFileCountLabel(totalFiles)" /></template>
    </PrksListHeader>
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
        <span class="types-page__badge-host work-html-slot" :data-prks-type-badge="row.value"></span>
        <span class="meta-row types-page__list-stats">{{ typeFileCountLabel(row.count) }}</span>
        <span class="types-page__list-arrow" aria-hidden="true" v-html="chevron"></span>
      </a>
    </div>
  </div>
</template>
