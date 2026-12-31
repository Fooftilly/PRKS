<script setup lang="ts">
import type { MatchFact } from './result-matches'

defineProps<{ matches: readonly MatchFact[] }>()
</script>

<template>
  <template v-for="({ label, parts }, index) in matches" :key="index">
    <template v-if="index">{{ ' · ' }}</template>{{ label }}<template v-if="parts.length">{{ ' ' }}<bdi><template
      v-for="(part, at) in parts" :key="at"
    ><mark v-if="part.hit">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></bdi></template>
  </template>
</template>

<style scoped>
mark { background: var(--search-mark); color: var(--text-primary); }
</style>
