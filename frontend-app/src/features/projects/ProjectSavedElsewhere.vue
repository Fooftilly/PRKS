<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksChoiceGroup from '../../components/PrksChoiceGroup.vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { t } from '../../i18n'
import { elsewhereNoteId } from './view'

const props = defineProps<{
  field: string
  forId: string
  draft: string
  value: string | undefined
  disabled: boolean
}>()

const keepSaved = defineModel<boolean>()
const KEEP_CHOICES = ['draft', 'saved'] as const
const kept = computed({
  get: () => keepSaved.value ? 'saved' as const : 'draft' as const,
  set: (choice) => { keepSaved.value = choice === 'saved' },
})
const expanded = ref(false)
const noteId = computed(() => elsewhereNoteId(props.forId, props.value))

// A newly typed change should never be silently skipped. A refresh of the
// saved copy alone leaves the user's choice to keep that copy intact.
watch(() => props.draft, () => { if (keepSaved.value) keepSaved.value = false })
watch(() => props.value, (value) => {
  expanded.value = false
  if (value === undefined && keepSaved.value) keepSaved.value = false
})

// Notes can be 100,000 characters, or many short lines. Limit both without
// splitting a Unicode code point. The full text remains available in place.
const preview = computed(() => {
  const text = props.value ?? ''
  let length = 0
  let lines = 1
  for (const char of text) {
    if (length >= 180 || (char === '\n' && ++lines > 3)) break
    length += char.length
  }
  return length < text.length ? text.slice(0, length) + '…' : null
})
</script>

<template>
  <div
    v-if="value !== undefined"
    class="project-comparison"
    :data-prks-elsewhere="field"
  >
    <div class="comparison-head">
      <span><PrksIcon name="cloud" size="sm" />{{ t('projects.edit.savedElsewhere') }}</span>
      <PrksButton
        v-if="preview"
        size="sm"
        variant="ghost"
        :aria-expanded="expanded"
        :aria-controls="noteId"
        @click="expanded = !expanded"
      >{{ expanded ? t('projects.edit.showLess') : t('projects.edit.showMore') }}</PrksButton>
    </div>
    <div :id="noteId" class="comparison-text">
      <span class="prks-sr-only">{{ t('projects.edit.savedElsewhere') }}</span>
      <div
        class="comparison-value"
        dir="auto"
        :tabindex="expanded ? 0 : undefined"
      >{{ !expanded && preview ? preview : value || t('projects.edit.clearedElsewhere') }}</div>
    </div>
    <PrksChoiceGroup
      :id="`${forId}-keep`"
      v-model="kept"
      class="comparison-actions"
      :label="t('projects.edit.keepOnSave')"
      :choices="KEEP_CHOICES"
      :label-for="(choice) => choice === 'saved' ? t('projects.edit.saved') : t('projects.edit.draft')"
      :disabled="disabled"
      :described-by="`${forId}-label ${noteId}`"
    />
  </div>
</template>

<style scoped>
.project-comparison {
  container-type: inline-size;
  min-width: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-auto-columns: minmax(12rem, 18rem);
  gap: var(--space-xs);
  padding: var(--space-sm);
  border-inline-start: 2px solid var(--success);
  background: var(--success-soft);
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
}
.comparison-head,
.comparison-head span {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-xs);
}
.comparison-head {
  justify-content: space-between;
  color: var(--text-success);
  font-size: var(--text-xs);
  font-weight: var(--weight-semibold);
}
.comparison-text { min-width: 0; }
.comparison-value[tabindex] {
  max-height: min(16rem, 40dvh);
  overflow: auto;
}
.comparison-value {
  white-space: pre-wrap;
  line-height: 1.5;
}
.comparison-actions {
  margin-block-start: var(--space-xs);
}
.project-comparison .prks-btn {
  white-space: normal;
  height: auto;
  scroll-margin-block: 5rem;
}
@container (min-width: 36rem) {
  .comparison-actions {
    grid-column: 2;
    grid-row: 1 / 3;
    margin: 0;
    align-self: start;
  }
}
@media (max-width: 900px), (any-pointer: coarse) {
  .project-comparison .prks-btn { min-height: 44px; }
}
</style>
