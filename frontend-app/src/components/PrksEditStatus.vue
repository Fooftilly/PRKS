<script setup lang="ts">
import type { EditStatus } from './edit-status'
import { t } from '../i18n'

defineProps<{
  status: EditStatus | null
}>()
</script>

<template>
  <div class="prks-edit-status" aria-live="polite">
    <p
      v-if="status && status.message"
      class="prks-inline-message"
      :class="{ 'prks-inline-message--error': status.kind === 'error' }"
      :data-prks-edit-status="status.kind"
    >
      <span v-if="status.kind === 'conflict'" class="prks-op-conflict">
        <span class="prks-status__dot" aria-hidden="true"></span>{{ t('components.editStatus.conflict') }}
      </span>
      <span v-else class="prks-status prks-status--danger">
        <span class="prks-status__dot" aria-hidden="true"></span>{{ t('components.editStatus.error') }}
      </span>
      <span data-prks-edit-status-message>{{ status.message }}</span>
    </p>
  </div>
</template>
