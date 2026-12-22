<script setup lang="ts">
import { t } from '../../i18n'
import { computed, nextTick, ref, watch } from 'vue'
import { useQuery, useQueryClient } from '@tanstack/vue-query'
import { changePassword, getAuthMode, passwordChangeError } from '../../api/account'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import { prksQueryKeys } from '../../query/keys'
import { refreshAccount } from './accountRefresh'
import { newPasswordProblem } from '../account/password-policy'
import SettingsAccountNotices from './SettingsAccountNotices.vue'
import SettingsAccountPasskeys from './SettingsAccountPasskeys.vue'
import SettingsAccountSessions from './SettingsAccountSessions.vue'
import { settingsActiveCategory, settingsOpenCount } from './navigation'
import { onSettingsClosed } from './onSettingsClosed'
import { retryWithFocus } from './retryFocus'

/**
 * Account (#1781): change the signed-in user's password. A change ends every
 * other session; this browser gets a new session cookie from the answer.
 * Passwords live only in these fields and are cleared after each answer.
 */
const emit = defineEmits<{ controlReady: []; sessionsPasswordAvailable: [available: boolean | null] }>()
const mode = useQuery({
  queryKey: prksQueryKeys.account.authMode(),
  enabled: computed(() => settingsActiveCategory.value === 'account'),
  staleTime: Number.POSITIVE_INFINITY,
  refetchOnWindowFocus: false,
  retry: false,
  queryFn: ({ signal }) => getAuthMode(signal),
})

const queryClient = useQueryClient()
const current = ref('')
const next = ref('')
const again = ref('')
const currentError = ref('')
const nextError = ref('')
const againError = ref('')
const formError = ref('')
const done = ref(false)
const busy = ref(false)

function clearMessages(): void {
  currentError.value = ''
  nextError.value = ''
  againError.value = ''
  formError.value = ''
  done.value = false
}

let opening = 0

function clearFields(): void {
  current.value = ''
  next.value = ''
  again.value = ''
}

function resetForm(): void {
  opening++
  clearFields()
  clearMessages()
}

onSettingsClosed(resetForm)
watch(settingsOpenCount, () => {
  resetForm()
  if (settingsActiveCategory.value === 'account' && mode.isError.value) void mode.refetch()
})

function focusInvalid(): void {
  void nextTick(() => {
    document.querySelector<HTMLInputElement>('#prks-account-password-form input[aria-invalid="true"]')?.focus()
  })
}

function check(): boolean {
  currentError.value = current.value ? '' : t('settings.account.enterCurrent')
  nextError.value = newPasswordProblem(next.value)
  againError.value = !nextError.value && next.value !== again.value ? t('settings.account.differ') : ''
  return !currentError.value && !nextError.value && !againError.value
}

async function submit(): Promise<void> {
  if (busy.value) return
  clearMessages()
  if (!check()) return focusInvalid()
  const at = opening
  busy.value = true
  try {
    await changePassword(current.value, next.value)
    if (at === opening) done.value = true
  } catch (error) {
    if (at !== opening) return
    const refused = passwordChangeError(error)
    if (refused.field === 'current') currentError.value = refused.message
    else if (refused.field === 'new') nextError.value = refused.message
    else formError.value = refused.message
    focusInvalid()
  } finally {
    if (at === opening) clearFields()
    busy.value = false
    // Also after a lost answer: a change ends every listed session and writes a notice.
    void refreshAccount(queryClient)
  }
}
</script>

<template>
  <h4 class="prks-settings-panel__title">{{ t('settings.account.title') }}</h4>
  <section class="prks-settings-section" aria-labelledby="prks-settings-password-heading">
    <PrksSectionHeader id="prks-settings-password-heading">{{ t('settings.account.passwordHeading') }}</PrksSectionHeader>
    <template v-if="mode.isError.value">
      <PrksInlineMessage tone="error" status>{{ t('settings.account.loadFailed') }}</PrksInlineMessage>
      <PrksButton id="prks-account-retry" icon="rotate-ccw" :busy="mode.isFetching.value" @click="retryWithFocus($event, mode.refetch)">
        {{ t('settings.account.retry') }}
      </PrksButton>
    </template>
    <p v-else-if="mode.isPending.value" class="prks-settings-hint" aria-live="polite">{{ t('settings.account.loading') }}</p>
    <p v-else-if="mode.data.value === 'loopback-owner'" id="prks-account-loopback" class="prks-settings-hint">
      {{ t('settings.account.loopback') }}
    </p>
    <form v-else id="prks-account-password-form" novalidate @submit.prevent="submit">
      <p class="prks-settings-hint">{{ t('settings.account.passwordHint') }}</p>
      <PrksField :label="t('settings.account.current')" for-id="prks-account-current" :error="currentError">
        <template #default="{ labelledBy, describedBy }">
          <input
            id="prks-account-current"
            v-model="current"
            :aria-labelledby="labelledBy"
            :aria-describedby="describedBy"
            class="prks-input"
            type="password"
            :readonly="busy"
            name="current-password"
            autocomplete="current-password"
            required
            aria-required="true"
            :aria-invalid="currentError ? 'true' : 'false'"
          />
        </template>
      </PrksField>
      <PrksField
        :label="t('settings.account.new')"
        for-id="prks-account-new"
        :help="t('account.password.help')"
        :error="nextError"
      >
        <template #default="{ labelledBy, describedBy }">
          <input
            id="prks-account-new"
            v-model="next"
            :aria-labelledby="labelledBy"
            :aria-describedby="describedBy"
            class="prks-input"
            type="password"
            :readonly="busy"
            name="new-password"
            autocomplete="new-password"
            required
            aria-required="true"
            :aria-invalid="nextError ? 'true' : 'false'"
          />
        </template>
      </PrksField>
      <PrksField :label="t('settings.account.again')" for-id="prks-account-again" :error="againError">
        <template #default="{ labelledBy, describedBy }">
          <input
            id="prks-account-again"
            v-model="again"
            :aria-labelledby="labelledBy"
            :aria-describedby="describedBy"
            class="prks-input"
            type="password"
            :readonly="busy"
            name="new-password-again"
            autocomplete="new-password"
            required
            aria-required="true"
            :aria-invalid="againError ? 'true' : 'false'"
          />
        </template>
      </PrksField>
      <PrksInlineMessage v-if="formError" tone="error" status>{{ formError }}</PrksInlineMessage>
      <PrksInlineMessage v-if="done" status>{{ t('settings.account.changed') }}</PrksInlineMessage>
      <div class="prks-form-actions">
        <PrksButton
          id="prks-account-change-password"
          icon="key-round"
          type="submit"
          variant="primary"
          :busy="busy"
          :busy-label="t('settings.account.changing')"
        >
          {{ t('settings.account.change') }}
        </PrksButton>
      </div>
    </form>
  </section>
  <SettingsAccountNotices v-if="mode.data.value === 'session'" />
  <SettingsAccountPasskeys v-if="mode.data.value === 'session'" @control-ready="emit('controlReady')" />
  <SettingsAccountSessions
    v-if="mode.data.value === 'session'"
    @password-ready="emit('controlReady')"
    @password-available="emit('sessionsPasswordAvailable', $event)"
  />
</template>
