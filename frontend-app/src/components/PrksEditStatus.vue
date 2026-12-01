<script setup lang="ts">
import type { EditStatus } from './edit-status'

defineProps<{
  status: EditStatus | null
}>()
</script>

<template>
  <div class="prks-edit-status" aria-live="polite">
    <p
      v-if="status && status.message"
      class="prks-inline-message"
      :class="status.kind === 'conflict' ? 'prks-inline-message--warning' : 'prks-inline-message--error'"
      :data-prks-edit-status="status.kind"
    >
      <span v-if="status.kind === 'conflict'" class="prks-op-conflict">
        <span class="prks-status__dot" aria-hidden="true"></span>Conflict
      </span>
      <span v-else class="prks-status prks-status--danger">
        <span class="prks-status__dot" aria-hidden="true"></span>Error
      </span>
      <span data-prks-edit-status-message>{{ status.message }}</span>
    </p>
  </div>
</template>
