<script setup lang="ts">
import { computed } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import { formatters, t } from '../../i18n'
import type { ArgumentDetail } from './types'

const props = defineProps<{ argument: ArgumentDetail }>()
const emit = defineEmits<{ jump: [heading: string] }>()

const sections = computed(() => [
  { heading: 'prks-arg-targets-h', icon: 'target', label: t('arguments.detail.respondsTo'), count: props.argument.targets.length },
  { heading: 'prks-arg-sources-h', icon: 'book-open', label: t('arguments.detail.sources'), count: props.argument.sources.length },
  { heading: 'prks-arg-resp-h', icon: 'messages-square', label: t('arguments.detail.responses'), count: props.argument.responses.length },
  { heading: 'prks-arg-mentions-h', icon: 'file-text', label: t('arguments.detail.mentions'), count: props.argument.mentions.length },
].filter(section => section.count))
</script>

<template>
  <div v-if="sections.length" class="argument-jumps">
    <PrksButton
      v-for="section in sections"
      :key="section.heading"
      :icon="section.icon"
      :title="section.label"
      :aria-label="t('arguments.detail.sectionCount', { section: section.label, count: formatters().number(section.count) })"
      variant="ghost"
      size="sm"
      @click="emit('jump', section.heading)"
    >
      <span class="argument-jumps__label">{{ section.label }}</span>
      <span>{{ formatters().number(section.count) }}</span>
    </PrksButton>
  </div>
</template>

<style scoped>
.argument-jumps {
  width: 100%;
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-xs);
}
.argument-jumps .prks-btn {
  min-width: 44px;
  padding-inline: var(--space-sm);
  white-space: normal;
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}
@media (max-width: 48rem), (any-pointer: coarse) {
  .argument-jumps .prks-btn { min-height: 44px; }
}
@container argument-detail (max-width: 36rem) {
  .argument-jumps .prks-btn { flex: 1 1 auto; }
  .prks-btn:not(:only-child):has(svg) .argument-jumps__label { display: none; }
}
</style>
