<script setup lang="ts">
import PrksButton from './PrksButton.vue'
import { t } from '../i18n'

defineProps<{
  title: string
  headingId?: string
  count?: number
  sub?: string
  actionId?: string
  actionLabel?: string
  actionIcon?: string
  actionRole?: string
  /** The action's write is in flight. */
  actionBusy?: boolean
}>()

const emit = defineEmits<{
  action: []
}>()
</script>

<template>
  <div>
    <div class="research-entity__section-head">
      <h3 :id="headingId">{{ title }}</h3>
      <div v-if="count != null || actionId || $slots.actions" class="research-entity__section-head-actions">
        <span v-if="count != null" class="research-entity__section-count">{{ count }}</span>
        <slot name="actions" />
        <PrksButton
          v-if="actionId"
          :id="actionId"
          :icon="actionIcon && actionLabel ? actionIcon : 'pencil'"
          :compact-label="actionIcon && actionLabel ? undefined : actionLabel || t('components.sectionHead.edit')"
          size="sm"
          :data-prks-role="actionRole"
          :busy="actionBusy"
          @click="emit('action')"
        >
          {{ actionLabel }}
        </PrksButton>
      </div>
    </div>
    <p v-if="sub" class="research-entity__section-sub meta-row">{{ sub }}</p>
  </div>
</template>
