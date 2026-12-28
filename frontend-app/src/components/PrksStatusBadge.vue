<script setup lang="ts">
/** The reading status of a file. A value that PRKS does not know shows as stored. */
import { computed } from 'vue'
import { workStatusLabel } from '../domain/labels'
import { isWorkStatus } from '../domain/work-status'
import PrksIcon from './PrksIcon.vue'

const props = defineProps<{ status: string }>()
const known = computed(() => isWorkStatus(props.status) ? props.status : undefined)
</script>

<template>
  <span class="status-badge" :data-status="known"><PrksIcon v-if="known" class="status-badge__icon" :status="known" />{{ known ? workStatusLabel(known) : status }}</span>
</template>
