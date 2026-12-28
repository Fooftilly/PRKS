<script setup lang="ts">
import { computed } from 'vue'
import type { SessionDevice } from '../../api/session-device'
import { t } from '../../i18n'
import { deviceText, deviceTitle } from './sessionDeviceText'

/** The device of one signed-in session, in the user's own list and in an owner's list of a member's sessions. */
const props = defineProps<{ device: SessionDevice & { name?: string | null }; current?: boolean }>()

const details = computed(() => {
  const { name, browser, system, trusted } = props.device
  const parts: string[] = []
  if (name && (browser || system)) parts.push(deviceText(props.device))
  if (trusted !== null) parts.push(trusted ? t('settings.sessionDevice.trusted') : t('settings.sessionDevice.shared'))
  return parts.join(' · ')
})
</script>

<template>
  <span class="prks-account-sessions__device">
    <strong>{{ deviceTitle(device) }}</strong>
    <span v-if="current" class="prks-badge prks-badge--neutral">{{ t('settings.account.thisBrowser') }}</span>
  </span>
  <span v-if="details">{{ details }}</span>
</template>
