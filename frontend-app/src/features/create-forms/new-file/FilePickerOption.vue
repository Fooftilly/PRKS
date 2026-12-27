<script setup lang="ts">
import PrksIcon from '../../../components/PrksIcon.vue'
import { t } from '../../../i18n'

defineProps<{ icon: string; label: string; detail?: string; similar?: boolean; enter?: boolean }>()
</script>

<template>
  <span class="prks-file-option">
    <PrksIcon :name="icon" size="nav" />
    <span>
      <strong>{{ label }}</strong>
      <span v-if="similar" class="result-item__note">{{ t('components.similarName') }}</span>
      <span v-if="detail" class="prks-file-option__detail">{{ detail }}</span>
    </span>
    <PrksIcon v-if="enter" name="corner-down-left" size="sm" class="prks-file-option__enter" />
  </span>
</template>
