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
      class="prks-segmented prks-segmented--normal project-choices"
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
.project-choices {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
}
.project-choices .prks-segmented__btn {
  gap: var(--space-sm);
  padding: var(--space-sm);
  min-height: 44px;
  overflow-wrap: anywhere;
}
.project-choices input {
  flex: none;
  margin: 0;
  accent-color: var(--accent);
  cursor: inherit;
}
:root[data-theme="dark"] .project-choices input { color-scheme: dark; }
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) .project-choices input { color-scheme: dark; }
}
.project-choices label:has(:focus-visible) {
  outline: 2px solid var(--focus-ring);
  outline-offset: -2px;
}
.project-choices label:has(:disabled) {
  cursor: not-allowed;
  opacity: 0.6;
}
@container (max-width: 36rem) {
  .project-choices { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .project-choices .prks-segmented__btn { justify-content: flex-start; }
}
@container (max-width: 16rem) {
  .project-choices { grid-template-columns: minmax(0, 1fr); }
}
</style>
