<script setup lang="ts">
import { computed, ref } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { workStatusLabel } from '../../domain/labels'
import { WORK_STATUSES, type WorkStatus } from '../../domain/work-status'
import { t } from '../../i18n'
import { filesText, targetIds, type SheetPart } from './selection'

const status = ref<WorkStatus | null>(null)
const files = computed(() => filesText(targetIds().length))

defineExpose<SheetPart>({
  get ready() { return !!status.value },
  get confirm() {
    return status.value
      ? t('bulk.confirm.status', { files: files.value, status: workStatusLabel(status.value) }) : t('bulk.confirm.chooseStatus')
  },
  get applyLabel() {
    return status.value
      ? t('bulk.markStatus', { files: files.value, status: workStatusLabel(status.value) }) : t('bulk.setStatusFor', { files: files.value })
  },
  apply() {
    if (status.value) return window.prksWorkSelectionSubmitPayload?.({ work_ids: targetIds(), action: 'set_status', status: status.value })
  },
})
</script>

<template>
  <div class="prks-segmented-wrap prks-segmented-wrap--status-row">
    <div class="prks-segmented prks-segmented--status prks-segmented--single-row" role="group" :aria-label="t('bulk.fileStatus')">
      <button
        v-for="value in WORK_STATUSES"
        :key="value"
        type="button"
        class="prks-segmented__btn"
        :class="{ 'prks-segmented__btn--active': value === status }"
        :data-value="value"
        :aria-pressed="value === status"
        @click="status = value"
      >
        <span class="prks-segmented__btn-icon"><PrksIcon :status="value" size="sm" /></span>
        <span class="prks-segmented__btn-label">{{ workStatusLabel(value) }}</span>
      </button>
    </div>
  </div>
</template>
