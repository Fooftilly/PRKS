<script setup lang="ts">
import { computed } from 'vue'
import type { LeftOutFiles } from '../../api/generated/openapi'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { t } from '../../i18n'
import { formatStorageBytes } from './storage-labels'

/** Tells which recordings a verified backup was made without. Shows nothing for a backup that holds them all. */
const props = defineProps<{ backup: Record<string, unknown> | null }>()

const left = computed(() => props.backup?.left_out as LeftOutFiles | undefined)
</script>

<template>
  <div v-if="left?.files" class="prks-left-out" data-prks-left-out>
    <PrksInlineMessage tone="warning">
      {{ t('settings.backup.leftOut', { count: left.files, size: formatStorageBytes(left.bytes) }) }}
      {{ t('settings.backup.leftOutEffect', { count: left.files }) }}
    </PrksInlineMessage>
    <details v-if="left.titles.length">
      <summary>{{ t('settings.backup.leftOutNames') }}</summary>
      <ul class="prks-left-out__names">
        <li v-for="(title, at) in left.titles" :key="at" dir="auto">{{ title }}</li>
        <li v-if="left.works > left.titles.length">{{ t('settings.backup.leftOutMore', { count: left.works - left.titles.length }) }}</li>
      </ul>
    </details>
  </div>
</template>

<style scoped>
.prks-left-out { display: grid; gap: var(--space-xs); font-size: var(--text-sm); }
.prks-left-out summary { width: fit-content; min-height: 28px; align-content: center; cursor: pointer; }
.prks-left-out__names { max-height: 12rem; margin: 0; padding-inline-start: var(--space-lg); overflow: auto; overflow-wrap: anywhere; }
@media (any-pointer: coarse) {
  .prks-left-out summary { min-height: 44px; }
}
</style>
