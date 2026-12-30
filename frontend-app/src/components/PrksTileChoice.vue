<script setup lang="ts" generic="T extends string">
/** One choice out of small tiles, each a color or an icon with a name (`role="radiogroup"`). */
import PrksIcon from './PrksIcon.vue'
import { newDomId } from './dom-id'

interface TileOption {
  readonly value: T
  readonly label: () => string
  /** CSS color of the tile. Without it the tile shows `icon`. */
  readonly swatch?: string
  readonly icon?: string
}

defineProps<{ label: string; options: readonly TileOption[]; modelValue: T; disabled?: boolean }>()
defineEmits<{ 'update:modelValue': [value: T] }>()
const id = newDomId()
</script>

<template>
  <div class="prks-field">
    <span :id="`${id}-label`" class="prks-field__label">{{ label }}</span>
    <slot />
    <div role="radiogroup" class="prks-tiles" :aria-labelledby="`${id}-label`">
      <label v-for="option in options" :key="option.value" class="prks-tiles__choice" :title="option.label()">
        <input
          type="radio"
          :name="id"
          :value="option.value"
          :checked="option.value === modelValue"
          :disabled="disabled"
          :aria-label="option.label()"
          :style="{ background: option.swatch }"
          @change="$emit('update:modelValue', option.value)"
        >
        <PrksIcon v-if="option.icon" :key="option.icon" :name="option.icon" size="nav" class="prks-tiles__icon" />
      </label>
    </div>
  </div>
</template>

<style scoped>
.prks-tiles { display: flex; flex-wrap: wrap; }
.prks-tiles__choice {
  position: relative;
  display: grid;
  place-items: center;
  width: 38px;
  height: 38px;
  cursor: pointer;
}
.prks-tiles__choice input {
  flex: none;
  grid-area: 1 / 1;
  width: 28px;
  height: 28px;
  margin: 0;
  appearance: none;
  border: 0;
  border-radius: 0;
  background: var(--surface-muted);
  cursor: inherit;
}
.prks-tiles__choice input:checked { box-shadow: 0 0 0 2px var(--surface), 0 0 0 4px var(--text-primary); }
.prks-tiles__choice input:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 5px; }
.prks-tiles__icon { grid-area: 1 / 1; pointer-events: none; }
@media (any-pointer: coarse), (max-width: 900px) {
  .prks-tiles__choice { width: 44px; height: 44px; }
}
@media (max-width: 480px) {
  .prks-tiles { display: grid; grid-template-columns: repeat(auto-fill, 44px); }
}
</style>
