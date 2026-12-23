<script lang="ts">
// A split workspace can have multiple Vue roots with the same route.
let sequence = 0
</script>

<script setup lang="ts">
import { t } from '../i18n'
import PrksInlineMessage from './PrksInlineMessage.vue'
import PrksNameFilter from './PrksNameFilter.vue'
import PrksScopeLine from './PrksScopeLine.vue'

defineProps<{ total: number; shown?: number; collection: HTMLElement | null }>()
const query = defineModel<string>({ required: true })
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
    <PrksScopeLine :shown="shown" :total="shown == null ? null : total" :filter="query" />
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
</style>
