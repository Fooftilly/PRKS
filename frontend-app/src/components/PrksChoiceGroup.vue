<script setup lang="ts" generic="T extends string">
import PrksIcon from './PrksIcon.vue'

defineProps<{
  id: string
  label: string
  choices: readonly T[]
  labelFor: (choice: T) => string
  /** Compact, labelled segments for a short set of choices with familiar icons. */
  icons?: Record<T, string>
  /** Short samples for narrow groups. Keep the full label as the accessible name. */
  shortLabelFor?: (choice: T) => string
  disabled: boolean
  describedBy?: string
}>()

const selected = defineModel<T>({ required: true })
</script>

<template>
  <div class="prks-field">
    <span :id="`${id}-label`" class="prks-field__label">{{ label }}</span>
    <div
      :id="id"
      role="radiogroup"
      class="prks-segmented prks-segmented--normal prks-choice-group"
      :class="{ 'prks-choice-group--compact': icons || shortLabelFor }"
      :aria-labelledby="`${id}-label`"
      :aria-describedby="describedBy"
    >
      <label
        v-for="choice in choices"
        :key="choice"
        class="prks-segmented__btn"
        :class="{ 'prks-segmented__btn--active': selected === choice }"
      >
        <input
          v-model="selected"
          type="radio"
          :name="id"
          :value="choice"
          :disabled="disabled"
          :aria-label="shortLabelFor ? labelFor(choice) : undefined"
          :title="shortLabelFor ? labelFor(choice) : undefined"
        >
        <PrksIcon v-if="icons" class="prks-choice-group__icon" :name="icons[choice]" size="sm" />
        <template v-if="shortLabelFor">
          <span class="prks-choice-group__short">{{ shortLabelFor(choice) }}</span>
          <span class="prks-choice-group__full">{{ labelFor(choice) }}</span>
        </template>
        <template v-else>{{ labelFor(choice) }}</template>
      </label>
    </div>
  </div>
</template>

<style scoped>
.prks-field { container-type: inline-size; }
.prks-choice-group {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
}
.prks-choice-group .prks-segmented__btn {
  gap: var(--space-sm);
  padding: var(--space-sm);
  min-height: 44px;
  overflow-wrap: anywhere;
}
.prks-choice-group input {
  flex: none;
  width: auto;
  min-height: 0;
  padding: 0;
  margin: 0;
  accent-color: var(--accent);
  cursor: inherit;
}
:root[data-theme="dark"] .prks-choice-group input { color-scheme: dark; }
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) .prks-choice-group input { color-scheme: dark; }
}
.prks-choice-group label:has(:focus-visible) {
  outline: 2px solid var(--focus-ring);
  outline-offset: -2px;
}
.prks-choice-group label:has(:disabled) {
  cursor: not-allowed;
  opacity: 0.6;
}
@container (max-width: 36rem) {
  .prks-choice-group {
    grid-auto-flow: row;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .prks-choice-group .prks-segmented__btn { justify-content: flex-start; }
}
@container (max-width: 16rem) {
  .prks-choice-group { grid-template-columns: minmax(0, 1fr); }
}
.prks-choice-group--compact {
  grid-template-columns: none;
  grid-auto-flow: column;
  grid-auto-columns: auto;
}
.prks-choice-group--compact .prks-segmented__btn {
  position: relative;
  justify-content: center;
  padding: var(--space-xs);
  gap: var(--space-xs);
}
/* Form labels default to semibold. Reserve that weight for the selected mode. */
.prks-choice-group--compact .prks-segmented__btn:not(.prks-segmented__btn--active) {
  font-weight: var(--weight-normal);
}
.prks-choice-group__icon {
  display: inline-flex;
  flex: none;
}
.prks-choice-group__short { display: none; }
@container (max-width: 24rem) {
  .prks-choice-group__full { display: none; }
  .prks-choice-group__short { display: block; }
}
.prks-choice-group--compact input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  opacity: 0;
}
@media (forced-colors: active) {
  .prks-choice-group--compact .prks-segmented__btn--active {
    box-shadow: none;
    text-decoration: underline;
  }
}
</style>
