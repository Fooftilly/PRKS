<script setup lang="ts">
/** Two filters of a list of files: the format and the document type. Empty is every one. */
import { computed } from 'vue'
import { WORK_FORMATS, workFormatLabel } from '../domain/work-format'
import { formatters, t } from '../i18n'

const props = defineProps<{
  disabled?: boolean
  /** How many files each choice has. Without it every choice shows. */
  counts?: { readonly formats: ReadonlyMap<string, number>; readonly types: ReadonlyMap<string, number> }
}>()
const format = defineModel<string>('format', { required: true })
const type = defineModel<string>('type', { required: true })

function known(choices: readonly { value: string; label: string }[], counts: ReadonlyMap<string, number> | undefined, chosen: string) {
  // Read without counts too: the labels of the document types do not follow the language by themselves.
  const write = formatters()
  return choices.filter(({ value }) => !counts || counts.has(value) || value === chosen)
    .map(({ value, label }) => ({ value, label: counts ? `${label} (${write.number(counts.get(value) ?? 0)})` : label }))
}

const formats = computed(() =>
  known(WORK_FORMATS.map((value) => ({ value, label: workFormatLabel(value) })), props.counts?.formats, format.value))
const types = computed(() => known(window.PRKS_DOC_TYPES ?? [], props.counts?.types, type.value))
</script>

<template>
  <span class="prks-kind-selects">
    <select v-model="format" class="prks-input" data-prks-role="format-filter" :disabled="disabled" :aria-label="t('components.kindFilter.format')" :title="t('components.kindFilter.format')">
      <option value="">{{ t('components.kindFilter.anyFormat') }}</option>
      <option v-if="format === '*'" value="*" disabled>{{ t('components.kindFilter.several') }}</option>
      <option v-for="one in formats" :key="one.value" :value="one.value">{{ one.label }}</option>
    </select>
    <select v-model="type" class="prks-input" data-prks-role="type-filter" :disabled="disabled" :aria-label="t('components.kindFilter.type')" :title="t('components.kindFilter.type')">
      <option value="">{{ t('components.kindFilter.anyType') }}</option>
      <option v-if="type === '*'" value="*" disabled>{{ t('components.kindFilter.several') }}</option>
      <option v-for="one in types" :key="one.value" :value="one.value">{{ one.label }}</option>
    </select>
  </span>
</template>

<style scoped>
.prks-kind-selects { display: flex; flex-wrap: wrap; gap: var(--space-sm); min-width: 0; }
.prks-kind-selects .prks-input { width: auto; max-width: 100%; min-width: 0; min-height: var(--control-height-md); }
@media (max-width: 900px), (any-pointer: coarse) {
  .prks-kind-selects { flex: 1 1 100%; }
  .prks-kind-selects .prks-input { flex: 1 1 9rem; min-height: 44px; }
}
</style>
