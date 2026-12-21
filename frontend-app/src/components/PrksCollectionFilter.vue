<script lang="ts">
// A split workspace can have multiple Vue roots with the same route.
let sequence = 0
</script>

<script setup lang="ts">
import { computed } from 'vue'
import { formatters, t } from '../i18n'
import PrksInlineMessage from './PrksInlineMessage.vue'
import PrksNameFilter from './PrksNameFilter.vue'
import { scopeLineParts } from './scopeLine'

const props = defineProps<{ total: number; shown?: number; collection: HTMLElement | null }>()
const query = defineModel<string>({ required: true })
const status = computed(() => {
  if (props.shown == null) return ''
  if (props.shown === 0) return t('folders.recent.noMatch')
  return scopeLineParts({ shown: props.shown, total: props.total, filter: query.value }).join(' · ')
})
const inputId = `prks-collection-filter-${++sequence}`

function focusFirst(collection: HTMLElement | null): void {
  if (!query.value.trim()) return
  const cards = collection?.querySelectorAll<HTMLElement>('.project-card--work-card') ?? []
  for (const card of cards) {
    if (!card.getClientRects().length) continue
    const control = card.querySelector<HTMLElement>('.work-card__checkbox') ??
      card.querySelector<HTMLElement>('.work-card__link')
    if (!control) continue
    control.focus()
    return
  }
}
</script>

<template>
  <div v-if="total > 1 || query" class="prks-collection-filter">
    <PrksNameFilter
      v-model="query"
      :input-id="inputId"
      :label="t('components.workCard.filter')"
      :placeholder="t('components.workCard.filter')"
      @submit="focusFirst(collection)"
    />
    <span v-if="shown != null" class="prks-collection-filter__count" aria-hidden="true">
      {{ formatters().number(shown) }} / {{ formatters().number(total) }}
    </span>
    <p class="prks-sr-only" role="status">{{ status }}</p>
  </div>
  <PrksInlineMessage v-if="total && shown === 0">{{ t('folders.recent.noMatch') }}</PrksInlineMessage>
</template>

<style scoped>
.prks-collection-filter {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  margin-block-end: var(--space-md);
  max-width: 32rem;
}
.prks-collection-filter .prks-name-filter {
  flex: 1;
  min-width: 0;
}
.prks-collection-filter__count {
  color: var(--text-secondary);
  font-size: var(--text-sm);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
</style>
