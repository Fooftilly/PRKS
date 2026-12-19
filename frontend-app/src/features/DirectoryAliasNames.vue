<script setup lang="ts">
import { t } from '../i18n'

defineProps<{ names: readonly string[]; match?: string }>()
</script>

<template>
  <span class="alias-names">
    <span class="prks-sr-only">{{ t('aliases.aliases') }} </span>
    <template v-for="(name, index) in names" :key="name">
      <span class="alias-name">
        <span v-if="index" aria-hidden="true"> · </span>
        <span :class="{ matched: name === match }">{{ name }}</span>
      </span>
    </template>
  </span>
</template>

<style scoped>
.alias-names {
  display: block;
  min-width: 0;
  margin-top: var(--space-xs);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
}
.alias-name {
  display: inline-block;
  max-width: 100%;
  white-space: pre-wrap;
}
.matched {
  font-weight: var(--weight-semibold);
  color: var(--accent-text);
}
</style>
