<script setup lang="ts">
/** A key of the keyboard. `name` is what a screen reader says when `sign` is only a picture of the key. */
defineProps<{ sign: string, name?: string }>()
</script>

<template>
  <kbd class="prks-key">
    <template v-if="name"><span aria-hidden="true">{{ sign }}</span><span class="prks-sr-only">{{ name }}</span></template>
    <template v-else>{{ sign }}</template>
  </kbd>
</template>

<style scoped>
.prks-key {
  padding: 2px 6px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--text-secondary);
  font-family: var(--font-family);
  font-size: 0.75rem;
  font-weight: 600;
}
</style>
