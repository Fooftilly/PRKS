<script setup lang="ts">
import PrksIcon from '../../components/PrksIcon.vue'

defineProps<{
  on: boolean
  label: string
  labelledBy: string
  describedBy?: string
  icon?: string
}>()

defineEmits<{ click: [] }>()
</script>

<template>
  <button
    type="button"
    class="prks-toggle"
    role="switch"
    :aria-checked="on ? 'true' : 'false'"
    :aria-labelledby="labelledBy"
    :aria-describedby="describedBy"
    @click="$emit('click')"
  >
    <span class="prks-toggle__name">
      <PrksIcon v-if="icon" :name="icon" size="nav" class="prks-toggle__icon" />
      <span :id="labelledBy" class="prks-setting-row__label">{{ label }}</span>
    </span>
    <span class="prks-toggle__track" aria-hidden="true">
      <span class="prks-toggle__thumb"></span>
    </span>
    <span v-if="describedBy" :id="describedBy" class="prks-settings-hint prks-toggle__hint"><slot /></span>
  </button>
</template>
