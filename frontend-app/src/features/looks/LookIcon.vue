<script setup lang="ts">
import PrksIcon from '../../components/PrksIcon.vue'

/** The icon of a record in its own color and symbol, or `fallback`, the icon of its kind. */
defineProps<{ color?: string; symbol?: string; fallback: string; size?: 'sm' | 'nav' }>()
</script>

<template>
  <PrksIcon :name="symbol || fallback" :size="size" :data-prks-color="color || undefined" />
</template>
