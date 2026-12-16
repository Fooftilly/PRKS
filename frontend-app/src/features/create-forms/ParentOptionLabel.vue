<script setup lang="ts">
import PrksIcon from '../../components/PrksIcon.vue'

defineProps<{ name: string; path: string; icon: 'folder' | 'users' }>()
</script>

<template>
  <span class="prks-parent-option">
    <PrksIcon :name="icon" size="nav" />
    <span>
      <strong>{{ name }}</strong>
      <span v-if="path" class="prks-parent-option__path">{{ path }}</span>
    </span>
  </span>
</template>
