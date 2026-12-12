<script setup lang="ts" generic="T extends string">
defineProps<{
  id: string
  label: string
  choices: readonly T[]
  labelFor: (choice: T) => string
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
      :aria-labelledby="`${id}-label`"
      :aria-describedby="describedBy"
    >
      <label
        v-for="choice in choices"
        :key="choice"
        class="prks-segmented__btn"
        :class="{ 'prks-segmented__btn--active': selected === choice }"
      >
        <input v-model="selected" type="radio" :name="id" :value="choice" :disabled="disabled">
        {{ labelFor(choice) }}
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
</style>
