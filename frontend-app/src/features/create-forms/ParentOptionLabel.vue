<script setup lang="ts">
import LookIcon from '../looks/LookIcon.vue'

defineProps<{ name: string; path: string; icon: 'folder' | 'users'; color?: string; symbol?: string }>()
</script>

<template>
  <span class="prks-parent-option">
    <LookIcon :color="color" :symbol="symbol" :fallback="icon" size="nav" />
    <span>
      <strong>{{ name }}</strong>
      <span v-if="path" class="prks-parent-option__path">{{ path }}</span>
    </span>
  </span>
</template>
