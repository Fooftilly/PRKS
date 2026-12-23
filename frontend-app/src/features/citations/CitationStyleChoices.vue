<script setup lang="ts">
import { computed } from 'vue'
import { t } from '../../i18n'
import PrksIcon from '../../components/PrksIcon.vue'
import { citationStyleLabel, importedStyles, isCitationStyle, libraryCitationStyle } from './styles'

const props = defineProps<{
  id: string
  value: string
  label: string
  work?: boolean
  disabled?: boolean
  deleting?: string
}>()
const emit = defineEmits<{ choose: [style: string] }>()
const library = computed(() => citationStyleLabel(libraryCitationStyle()))
const unavailable = computed(() => props.work && props.value && !isCitationStyle(props.value))
const choices = computed(() => [
  { id: 'apa', text: t('citations.short.apa') },
  { id: 'modern-language-association', text: t('citations.short.mla') },
  { id: 'ieee', text: t('citations.style.ieee') },
  { id: 'harvard-cite-them-right', text: t('citations.short.harvard') },
  { id: 'nlm-citation-sequence', text: t('citations.short.vancouver') },
  { id: 'chicago-author-date', text: t('citations.short.chicagoAuthorDate') },
  { id: 'chicago-notes-bibliography', text: t('citations.short.chicagoNotes') },
].map(option => ({ ...option, full: citationStyleLabel(option.id) })))

function choose(id: string): void {
  if (!props.disabled && id !== props.value) emit('choose', id)
}
</script>

<template>
  <div :id="id" class="citation-choices" role="group" :aria-label="label" tabindex="-1">
    <label v-if="work" class="citation-option citation-default">
      <input type="radio" :name="id" value="" :disabled="disabled" :checked="!value" @change="choose('')">
      <span>{{ t('work.meta.libraryDefault', { style: library }) }}</span>
    </label>
    <div class="citation-grid">
      <template v-for="option in choices" :key="option.id">
        <label class="citation-option" :title="option.full">
          <input
            type="radio" :name="id" :value="option.id" :checked="value === option.id" :disabled="disabled"
            :aria-describedby="option.full !== option.text ? `${id}-${option.id}-full` : undefined" @change="choose(option.id)"
          >
          <span>{{ option.text }}</span>
        </label>
        <span v-if="option.full !== option.text" :id="`${id}-${option.id}-full`" class="prks-sr-only">{{ option.full }}</span>
      </template>
    </div>
    <div v-if="importedStyles.length" class="citation-custom">
      <span class="citation-custom__label">{{ t('work.meta.imported') }}</span>
      <div class="citation-custom__list" role="list" :aria-label="t('settings.export.imported.list')">
        <div v-for="style in importedStyles" :key="style.id" role="listitem" :data-prks-style-id="style.id" class="citation-custom__row">
          <label class="citation-option">
            <input type="radio" :name="id" :value="style.id" :checked="value === style.id" :disabled="disabled || deleting === style.id" @change="choose(style.id)">
            <span>{{ style.label }}</span>
          </label>
          <slot name="action" :style="style" />
        </div>
      </div>
    </div>
    <div v-if="value" class="citation-current">
      <PrksIcon :name="unavailable ? 'info' : 'check'" size="nav" />
      <span>{{ unavailable ? t('work.meta.unlistedStyle') : citationStyleLabel(value) }}</span>
    </div>
  </div>
</template>

<style scoped>
.citation-choices {
  container-type: inline-size;
  display: grid;
  gap: var(--space-xs);
  min-width: 0;
  outline-offset: -2px;
}
.citation-grid {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: var(--space-xs);
}
.citation-grid > label { grid-column: span 2; }
.citation-grid > label:nth-of-type(n+4) { grid-column: span 3; }
@container (min-width: 30rem) {
  .citation-grid { grid-template-columns: repeat(12, minmax(0, 1fr)); }
  .citation-grid > label:nth-of-type(n+6) { grid-column: span 6; }
}
.citation-choices .citation-option {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
  min-height: var(--control-height-md);
  padding: var(--space-xs);
  margin: 0;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text-primary);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
  line-height: 1.3;
  text-align: center;
  text-wrap: balance;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.citation-option input[type="radio"] {
  position: absolute;
  inset: 0;
  margin: 0;
  width: 100%;
  height: 100%;
  min-height: 0;
  opacity: 0;
  cursor: inherit;
}
.citation-option:hover { border-color: var(--accent); }
.citation-choices .citation-option:has(:checked) {
  background: var(--surface-selected);
  color: var(--text-primary);
  border-color: var(--border-strong);
  font-weight: var(--weight-semibold);
}
.citation-option:has(:focus-visible) { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
.citation-choices .citation-option:has(:disabled) { cursor: not-allowed; opacity: 0.65; }
.citation-custom__list {
  display: grid;
  max-height: min(12rem, 35dvh);
  overflow: auto;
  gap: var(--space-xs);
}
.citation-custom__row, .citation-current {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  overflow-wrap: anywhere;
}
.citation-custom__row .citation-option { flex: 1; }
.citation-custom__row :deep(.prks-btn) { outline-offset: -2px; }
.citation-custom__label, .citation-current {
  font-size: var(--text-sm);
  color: var(--text-secondary);
}
.citation-custom__label { display: block; margin-block: var(--space-xs); }
.citation-current { padding-block: var(--space-xs); }
.citation-current > :first-child { flex-shrink: 0; }
@media (max-width: 900px), (any-pointer: coarse) {
  .citation-choices .citation-option, .citation-custom__row :deep(.prks-btn) { min-height: 44px; }
}
</style>
