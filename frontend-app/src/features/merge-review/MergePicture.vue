<script setup lang="ts">
/** The small cover of a file. A picture that does not load leaves its place empty. */
import { ref } from 'vue'

defineProps<{ src?: string }>()
const failed = ref(false)
</script>

<template>
  <span class="prks-merge-picture" aria-hidden="true">
    <img v-if="src && !failed" :src="src" alt="" loading="lazy" decoding="async" @error="failed = true">
  </span>
</template>

<style scoped>
.prks-merge-picture {
  flex: none;
  width: 2.75rem;
  height: 3.75rem;
  border: 1px solid var(--border);
  background: var(--surface);
  overflow: hidden;
}
.prks-merge-picture img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: top;
}
</style>
