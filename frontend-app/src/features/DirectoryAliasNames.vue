<script setup lang="ts">
import { t } from '../i18n'

defineProps<{ names: readonly string[]; match?: string }>()
</script>

<template>
  <span class="alias-names">
    <span class="prks-sr-only">{{ t('aliases.aliases') }} </span>
    <span v-for="(name, index) in names" :key="name" class="alias-name">
      <span v-if="index" class="separator" aria-hidden="true"> · </span>
      <span :class="{ matched: name === match }">{{ name }}</span>
    </span>
  </span>
</template>

<style scoped>
.alias-names {
  display: flex;
  flex-wrap: wrap;
  column-gap: var(--space-md);
  overflow: clip;
  min-width: 0;
  margin-top: var(--space-xs);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
}
.alias-name {
  position: relative;
  max-width: 100%;
}
/* A separator lives in the gap. At the start of a wrapped line it sits
   outside the list, leaving every alias aligned with the name above. */
.separator {
  position: absolute;
  inset-inline-end: 100%;
  width: var(--space-md);
  text-align: center;
}
.matched {
  font-weight: var(--weight-semibold);
  color: var(--text-primary);
}
</style>
