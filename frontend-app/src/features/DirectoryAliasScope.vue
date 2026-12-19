<script setup lang="ts">
import PrksButton from '../components/PrksButton.vue'
import PrksScopeLine from '../components/PrksScopeLine.vue'
import { formatters, t } from '../i18n'

const props = defineProps<{ available: boolean; shown: number; total: number; filter: string }>()
const active = defineModel<boolean>({ required: true })

function toggle(event: MouseEvent) {
  const next = !active.value
  active.value = next
  // Removing the last alias leaves an active toggle with no rows. Turning
  // it off removes the toggle too, so hand focus back to the name filter.
  if (!next && !props.available && event.currentTarget instanceof HTMLElement) {
    event.currentTarget.closest('.page-header')?.querySelector<HTMLInputElement>('input[type="search"]')?.focus()
  }
}
</script>

<template>
  <div class="alias-scope">
    <PrksScopeLine
      :total="total"
      :shown="shown"
      :filter="filter"
      :text="active || (available && filter) ? t('aliases.scope', { shown: formatters().number(shown), total: formatters().number(total) }) : undefined"
    />
    <PrksButton
      v-if="active || available"
      variant="secondary"
      icon="list-filter"
      data-directory-aliases
      :aria-pressed="active"
      :title="t('aliases.showOnly')"
      @click="toggle"
    >{{ t('aliases.aliases') }}</PrksButton>
  </div>
</template>

<style scoped>
.alias-scope {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  flex-wrap: wrap;
  min-width: 0;
  margin-inline-start: auto;
}
button[aria-pressed="true"] {
  color: var(--accent-text);
  background: var(--accent-soft);
  border-color: var(--accent-text);
}
button:focus-visible { outline-offset: -3px; }
</style>
