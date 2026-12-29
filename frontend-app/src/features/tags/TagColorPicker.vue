<script setup lang="ts">
import { computed } from 'vue'
import PrksTileChoice from '../../components/PrksTileChoice.vue'
import { t } from '../../i18n'
import { TAG_COLORS } from './projection'

const props = defineProps<{ color: string; ownColor: string }>()
defineEmits<{ pick: [color: string] }>()

/** The fixed colors, after the color of a tag that has another one, as from an import. */
const choices = computed(() => (TAG_COLORS.some(({ value }) => value === props.ownColor)
  ? TAG_COLORS
  : [{ value: props.ownColor, label: () => t('tags.colors.current') }, ...TAG_COLORS])
  .map((choice) => ({ ...choice, swatch: choice.value })))
</script>

<template>
  <PrksTileChoice :label="t('tags.color')" :options="choices" :model-value="color" @update:model-value="$emit('pick', $event)" />
</template>
