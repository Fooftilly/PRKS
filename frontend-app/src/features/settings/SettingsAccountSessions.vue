<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useQuery, useQueryClient } from '@tanstack/vue-query'
import { formatters, t } from '../../i18n'
import {
  endAccountSessions,
  endSessionsError,
  listAccountSessions,
  signOutThisBrowser,
  type AccountSession,
} from '../../api/account'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import { prksQueryKeys } from '../../query/keys'
import { settingsActiveCategory, settingsOpenCount } from './navigation'

/**
 * Signed-in sessions (#1783): the user's live sessions, signing one out or
 * every other one after the current password, and signing out this browser.
 * The password lives only in its field and is cleared after each answer.
 */
const emit = defineEmits<{ passwordReady: []; passwordAvailable: [available: boolean | null] }>()
const queryClient = useQueryClient()
const list = useQuery({
  queryKey: prksQueryKeys.account.sessions(),
  enabled: computed(() => settingsActiveCategory.value === 'account'),
  staleTime: 0,
  refetchOnWindowFocus: false,
  retry: false,
  queryFn: ({ signal }) => listAccountSessions(signal),
})

// Settings keeps this panel mounted, so read again when the category or the modal reopens.
function readBefore(): boolean {
  return list.data.value !== undefined || list.isError.value
}
watch(settingsActiveCategory, (now, before) => {
  if (now === 'account' && before !== 'account' && readBefore()) void list.refetch()
})
watch(settingsOpenCount, () => {
  if (settingsActiveCategory.value === 'account' && readBefore()) void list.refetch()
})

const sessions = computed<AccountSession[]>(() => list.data.value ?? [])
const others = computed(() => sessions.value.filter((row) => !row.current))
watch(
  () => list.isPending.value ? null : !list.isError.value && others.value.length > 0,
  (available) => emit('passwordAvailable', available),
  { immediate: true },
)
const password = ref('')
const passwordError = ref('')
const formError = ref('')
const status = ref('')
const busy = ref<string | null>(null)
const signingOut = ref(false)

function when(value: string): string {
  return formatters().dateTime(value) || value
}

async function end(target: string | 'others'): Promise<void> {
  if (busy.value) return
  passwordError.value = ''
  formError.value = ''
  status.value = ''
  if (!password.value) {
    passwordError.value = t('settings.account.enterCurrent')
    return
  }
  busy.value = target
  try {
    const { ended, signedOut } = await endAccountSessions(password.value, target)
    if (signedOut) {
      window.location.reload()
      return
    }
    status.value = target === 'others'
      ? t('settings.account.endedOthers', { count: ended })
      : t('settings.account.endedOne')
  } catch (error) {
    const refused = endSessionsError(error)
    if (refused.field === 'current') passwordError.value = refused.message
    else formError.value = refused.message
  } finally {
    password.value = ''
    busy.value = null
    await queryClient.invalidateQueries({ queryKey: prksQueryKeys.account.sessions() })
  }
}

async function signOutHere(): Promise<void> {
  if (signingOut.value) return
  formError.value = ''
  signingOut.value = true
  try {
    if (!(await signOutThisBrowser())) signingOut.value = false
  } catch {
    formError.value = t('shell.signOut.failed')
    signingOut.value = false
  }
}
</script>

<template>
  <section class="prks-settings-section" aria-labelledby="prks-settings-sessions-heading">
    <PrksSectionHeader id="prks-settings-sessions-heading">{{ t('settings.account.sessionsHeading') }}</PrksSectionHeader>
    <div class="prks-form-actions">
      <PrksButton
        id="prks-account-sign-out"
        variant="secondary"
        :busy="signingOut"
        :busy-label="t('settings.account.ending')"
        @click="signOutHere"
      >
        {{ t('settings.account.signOutHere') }}
      </PrksButton>
    </div>
    <template v-if="list.isError.value">
      <PrksInlineMessage tone="error" status>{{ t('settings.account.sessionsFailed') }}</PrksInlineMessage>
      <PrksButton variant="secondary" @click="list.refetch()">{{ t('settings.account.retry') }}</PrksButton>
    </template>
    <p v-else-if="list.isPending.value" class="prks-settings-hint" aria-live="polite">
      {{ t('settings.account.sessionsLoading') }}
    </p>
    <template v-else>
      <p class="prks-settings-hint">{{ t('settings.account.sessionsHint') }}</p>
      <ul id="prks-account-sessions" class="prks-account-sessions">
        <li v-for="row in sessions" :key="row.id" class="prks-account-sessions__row" :data-session-current="row.current ? 'true' : 'false'">
          <div class="prks-account-sessions__facts">
            <strong v-if="row.current">{{ t('settings.account.thisBrowser') }}</strong>
            <span>{{ t('settings.account.signedInAt', { time: when(row.createdAt) }) }}</span>
            <span class="prks-account-sessions__note">{{ t('settings.account.lastUsedAt', { time: when(row.lastUsedAt) }) }}</span>
            <span class="prks-account-sessions__note">{{ t('settings.account.endsAt', { time: when(row.expiresAt) }) }}</span>
          </div>
          <PrksButton
            v-if="!row.current"
            variant="secondary"
            :aria-label="t('settings.account.endOneLabel', { time: when(row.createdAt) })"
            :busy="busy === row.id"
            :busy-label="t('settings.account.ending')"
            :disabled="busy !== null"
            @click="end(row.id)"
          >
            {{ t('settings.account.endOne') }}
          </PrksButton>
        </li>
      </ul>
      <p v-if="others.length === 0" class="prks-settings-hint">{{ t('settings.account.noOthers') }}</p>
      <form v-else id="prks-account-sessions-form" novalidate @submit.prevent="end('others')">
        <PrksField :label="t('settings.account.sessionsPassword')" for-id="prks-account-sessions-current" :error="passwordError">
          <template #default="{ labelledBy, describedBy }">
            <input
              id="prks-account-sessions-current"
              @vue:mounted="emit('passwordReady')"
              v-model="password"
              :aria-labelledby="labelledBy"
              :aria-describedby="describedBy"
              class="prks-input"
              type="password"
              name="current-password"
              autocomplete="current-password"
              :aria-invalid="passwordError ? 'true' : 'false'"
            />
          </template>
        </PrksField>
        <div class="prks-form-actions">
          <PrksButton
            id="prks-account-end-others"
            type="submit"
            variant="secondary"
            :busy="busy === 'others'"
            :busy-label="t('settings.account.ending')"
            :disabled="busy !== null"
          >
            {{ t('settings.account.endOthers') }}
          </PrksButton>
        </div>
      </form>
    </template>
    <PrksInlineMessage v-if="formError" tone="error" status>{{ formError }}</PrksInlineMessage>
    <PrksInlineMessage v-if="status" status>{{ status }}</PrksInlineMessage>
  </section>
</template>
