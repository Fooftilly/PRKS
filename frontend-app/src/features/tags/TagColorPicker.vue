<script setup lang="ts">
import { computed } from 'vue'
import { newDomId } from '../../components/dom-id'
import { t } from '../../i18n'
import { TAG_COLORS } from './projection'

const props = defineProps<{ color: string; ownColor: string }>()
const emit = defineEmits<{ pick: [color: string] }>()
const id = newDomId()

/** The fixed colors, after the color of a tag that has another one, as from an import. */
const choices = computed(() => TAG_COLORS.some(({ value }) => value === props.ownColor)
  ? TAG_COLORS
  : [{ value: props.ownColor, label: () => t('tags.colors.current') }, ...TAG_COLORS])
</script>

<template>
  <div class="prks-field">
    <span :id="`${id}-label`" class="prks-field__label">{{ t('tags.color') }}</span>
    <div role="radiogroup" class="tag-colors" :aria-labelledby="`${id}-label`">
      <label
        v-for="choice in choices"
        :key="choice.value"
        class="tag-colors__choice"
        :title="choice.label()"
        :style="{ '--tag-accent': choice.value }"
      >
        <input
          type="radio"
          :name="id"
          :value="choice.value"
          :checked="choice.value === color"
          :aria-label="choice.label()"
          @change="emit('pick', choice.value)"
        >
      </label>
    </div>
  </div>
</template>

<style scoped>
.tag-colors { display: flex; flex-wrap: wrap; }
.tag-colors__choice {
  position: relative;
  display: grid;
  place-items: center;
  width: 38px;
  height: 38px;
  cursor: pointer;
}
.tag-colors__choice input {
  flex: none;
  width: 28px;
  height: 28px;
  margin: 0;
  appearance: none;
  border: 0;
  border-radius: 0;
  background: var(--tag-accent);
  cursor: inherit;
}
.tag-colors__choice input:checked { box-shadow: 0 0 0 2px var(--surface), 0 0 0 4px var(--text-primary); }
.tag-colors__choice input:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 5px; }
@media (any-pointer: coarse), (max-width: 900px) {
  .tag-colors__choice { width: 44px; height: 44px; }
}
@media (max-width: 480px) {
  .tag-colors { display: grid; grid-template-columns: repeat(4, 44px); }
}
</style>
