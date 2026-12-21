<script setup lang="ts">
import PrksIcon from '../../../components/PrksIcon.vue'

defineProps<{ icon: string; label: string; detail?: string; enter?: boolean }>()
</script>

<template>
  <span class="prks-file-option">
    <PrksIcon :name="icon" size="nav" />
    <span>
      <strong>{{ label }}</strong>
      <span v-if="detail" class="prks-file-option__detail">{{ detail }}</span>
    </span>
    <PrksIcon v-if="enter" name="corner-down-left" size="sm" class="prks-file-option__enter" />
  </span>
</template>
