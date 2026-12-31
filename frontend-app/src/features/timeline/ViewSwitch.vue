<script setup lang="ts">
import PrksIcon from '../../components/PrksIcon.vue'
import { t } from '../../i18n'

const timeline = defineModel<boolean>({ required: true })
</script>

<template>
  <div class="prks-segmented prks-segmented--normal" role="group" :aria-label="t('timeline.view.label')" data-prks-role="timeline-switch">
    <button type="button" class="prks-segmented__btn" :class="{ 'prks-segmented__btn--active': !timeline }" :aria-pressed="!timeline" @click="timeline = false">
      <PrksIcon name="list" size="sm" />{{ t('timeline.view.list') }}
    </button>
    <button type="button" class="prks-segmented__btn" :class="{ 'prks-segmented__btn--active': timeline }" :aria-pressed="timeline" @click="timeline = true">
      <PrksIcon name="chart-gantt" size="sm" />{{ t('timeline.view.timeline') }}
    </button>
  </div>
</template>

<style scoped>
.prks-segmented { flex: none; }
.prks-segmented__btn { gap: var(--space-xs); }
@media (max-width: 900px), (any-pointer: coarse) {
  .prks-segmented { height: auto; }
  .prks-segmented__btn { min-height: 44px; }
}
</style>
