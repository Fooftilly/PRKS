<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useQuery, useQueryClient } from '@tanstack/vue-query'
import { formatters, t } from '../../i18n'
import {
  deviceTrust,
  endAccountSessions,
  endSessionsError,
  listAccountSessions,
  nameAccountSession,
  nameSessionError,
  signOutThisBrowser,
  type AccountSession,
} from '../../api/account'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import SettingsRemoveBrowserData from './SettingsRemoveBrowserData.vue'
import { prksQueryKeys } from '../../query/keys'
import { rereadOnReturn } from './accountRefresh'
import { onSettingsClosed } from './onSettingsClosed'
import { settingsActiveCategory, settingsOpenCount } from './navigation'
import { retryWithFocus } from './retryFocus'
import { deviceTitle } from './sessionDeviceText'
import SettingsSessionDevice from './SettingsSessionDevice.vue'

/**
 * Signed-in sessions (#1783): the user's live sessions, signing one out or
 * every other one after the current password, naming a device, and signing out
 * this browser.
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

rereadOnReturn(queryClient, prksQueryKeys.account.sessions(), list)
watch(settingsOpenCount, resetForm)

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
const removingData = ref(false)
// Until it is known, only the sign-out that removes the data is offered. Read again on each open: a
// sign-in in another tab can change it.
const trust = ref<'trusted' | 'shared' | null>(null)
let trustRead = 0
async function readTrust(): Promise<void> {
  const at = ++trustRead
  const value = await deviceTrust()
  if (at === trustRead) trust.value = value
}
onMounted(readTrust)
watch(settingsOpenCount, readTrust)

const selected = ref<string | null>(null)
const selectedSession = computed(() => others.value.find((row) => row.id === selected.value))
const selectedLabel = computed(() => selectedSession.value
  ? endLabel(selectedSession.value)
  : '')
const passwordField = ref<HTMLInputElement | null>(null)
const naming = ref<string | null>(null)
const nameText = ref('')
const nameError = ref('')
let opening = 0

function resetForm(): void {
  opening++
  selected.value = null
  naming.value = null
  password.value = ''
  passwordError.value = ''
  formError.value = ''
  status.value = ''
}

onSettingsClosed(resetForm)
watch(others, (rows) => {
  if (!rows.length || (selected.value && !selectedSession.value)) {
    password.value = ''
    passwordError.value = ''
    selected.value = null
  }
})

function cancelTarget(): void {
  const id = selected.value
  resetForm()
  if (id) document.getElementById(`prks-account-end-${id}`)?.focus()
}

function when(value: string): string {
  return formatters().dateTime(value) || value
}

function endLabel(row: AccountSession): string {
  return t('settings.account.endOneLabel', { device: deviceTitle(row), time: when(row.createdAt) })
}

function focusSoon(id: string): void {
  void nextTick(() => document.getElementById(id)?.focus())
}

function startNaming(row: AccountSession): void {
  resetForm()
  naming.value = row.id
  nameText.value = row.name ?? ''
  nameError.value = ''
  focusSoon(`prks-account-session-name-${row.id}`)
}

function closeNaming(id: string): void {
  naming.value = null
  focusSoon(`prks-account-name-${id}`)
}

async function saveName(row: AccountSession): Promise<void> {
  if (busy.value) return
  nameError.value = ''
  formError.value = ''
  const at = opening
  busy.value = `name:${row.id}`
  try {
    await nameAccountSession(row.id, nameText.value.trim())
    await queryClient.invalidateQueries({ queryKey: prksQueryKeys.account.sessions() })
    if (at !== opening) return
    status.value = t('settings.sessionDevice.nameSaved')
    closeNaming(row.id)
  } catch (error) {
    if (at !== opening) return
    const refused = nameSessionError(error)
    if (refused.field === 'name') {
      nameError.value = refused.message
      focusSoon(`prks-account-session-name-${row.id}`)
      return
    }
    formError.value = refused.message
    // Without an answer, the server can still have saved the name.
    await queryClient.invalidateQueries({ queryKey: prksQueryKeys.account.sessions() })
    if (at !== opening || sessions.value.some((other) => other.id === row.id)) return
    naming.value = null
    const here = sessions.value.find((other) => other.current)
    if (here) focusSoon(`prks-account-name-${here.id}`)
  } finally {
    busy.value = null
  }
}

async function end(target: string | 'others'): Promise<void> {
  if (busy.value) return
  passwordError.value = ''
  formError.value = ''
  status.value = ''
  // Enter must continue the user's single-session action, never widen it to all sessions.
  selected.value = target === 'others' ? null : target
  if (!password.value) {
    passwordError.value = t('settings.account.enterCurrent')
    await nextTick()
    passwordField.value?.focus()
    return
  }
  const at = opening
  busy.value = target
  try {
    const { ended, signedOut } = await endAccountSessions(password.value, target)
    if (signedOut) {
      window.location.reload()
      return
    }
    if (at !== opening) return
    selected.value = null
    status.value = target === 'others'
      ? t('settings.account.endedOthers', { count: ended })
      : t('settings.account.endedOne')
  } catch (error) {
    if (at !== opening) return
    const refused = endSessionsError(error)
    if (refused.field === 'current') {
      passwordError.value = refused.message
      void nextTick(() => passwordField.value?.focus())
    } else formError.value = refused.message
  } finally {
    if (at === opening) password.value = ''
    busy.value = null
    await queryClient.invalidateQueries({ queryKey: prksQueryKeys.account.sessions() })
  }
}

async function signOutHere(): Promise<void> {
  if (signingOut.value) return
  formError.value = ''
  signingOut.value = true
  try {
    // A sign-in in another tab can have made this a shared device since Settings opened.
    const current = await deviceTrust()
    if (current !== 'trusted') {
      trustRead++
      trust.value = current
      signingOut.value = false
      await nextTick()
      document.getElementById('prks-account-remove-data')?.focus()
      return
    }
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
    <p v-if="trust" class="prks-settings-hint" data-device-trust :data-trust="trust">
      {{ trust === 'trusted' ? t('settings.account.device.trusted') : t('settings.account.device.shared') }}
    </p>
    <div v-if="trust === 'trusted'" class="prks-form-actions">
      <PrksButton
        id="prks-account-sign-out"
        icon="log-out"
        variant="secondary"
        :busy="signingOut"
        :busy-label="t('settings.account.ending')"
        :disabled="removingData"
        @click="signOutHere"
      >
        {{ t('settings.account.signOutHere') }}
      </PrksButton>
    </div>
    <SettingsRemoveBrowserData :disabled="signingOut" :shared="trust !== 'trusted'" @busy="removingData = $event" />
    <template v-if="list.isError.value">
      <PrksInlineMessage tone="error" status>{{ t('settings.account.sessionsFailed') }}</PrksInlineMessage>
      <PrksButton variant="secondary" @click="retryWithFocus($event, list.refetch)">{{ t('settings.account.retry') }}</PrksButton>
    </template>
    <p v-else-if="list.isPending.value" class="prks-settings-hint" aria-live="polite">
      {{ t('settings.account.sessionsLoading') }}
    </p>
    <template v-else>
      <p class="prks-settings-hint">{{ t('settings.account.sessionsHint') }}</p>
      <ul id="prks-account-sessions" class="prks-account-sessions">
        <li v-for="row in sessions" :key="row.id" class="prks-account-sessions__row" :data-session-current="row.current ? 'true' : 'false'">
          <form
            v-if="naming === row.id"
            data-prks-escape-scope
            class="prks-account-sessions__facts"
            novalidate
            @submit.prevent="saveName(row)"
          >
            <PrksField
              :label="t('settings.sessionDevice.name')"
              :for-id="`prks-account-session-name-${row.id}`"
              :help="t('settings.sessionDevice.nameHelp')"
              :error="nameError"
            >
              <template #default="{ labelledBy, describedBy }">
                <input
                  :id="`prks-account-session-name-${row.id}`"
                  v-model="nameText"
                  :aria-labelledby="labelledBy"
                  :aria-describedby="describedBy"
                  class="prks-input"
                  type="text"
                  autocomplete="off"
                  maxlength="60"
                  :placeholder="deviceTitle({ ...row, name: null })"
                  :readonly="busy !== null"
                  :aria-invalid="nameError ? 'true' : 'false'"
                />
              </template>
            </PrksField>
            <div class="prks-form-actions">
              <PrksButton
                type="submit"
                variant="primary"
                :busy="busy === `name:${row.id}`"
                :busy-label="t('settings.passkeys.saving')"
                :disabled="busy !== null"
              >
                {{ t('settings.passkeys.save') }}
              </PrksButton>
              <PrksButton variant="ghost" data-prks-escape-cancel :disabled="busy !== null" @click="closeNaming(row.id)">{{ t('common.action.cancel') }}</PrksButton>
            </div>
          </form>
          <div v-else class="prks-account-sessions__facts">
            <SettingsSessionDevice :device="row" :current="row.current" />
            <span class="prks-account-sessions__note">{{ t('settings.account.signedInAt', { time: when(row.createdAt) }) }}</span>
            <span class="prks-account-sessions__note">{{ t('settings.account.lastUsedAt', { time: when(row.lastUsedAt) }) }}</span>
            <span class="prks-account-sessions__note">{{ t('settings.account.endsAt', { time: when(row.expiresAt) }) }}</span>
          </div>
          <div v-if="naming !== row.id" class="prks-form-actions">
            <PrksButton
              :id="`prks-account-name-${row.id}`"
              icon="pencil"
              :compact-label="t('settings.sessionDevice.rename')"
              variant="secondary"
              :aria-label="t('settings.sessionDevice.renameLabel', { device: deviceTitle(row), time: when(row.createdAt) })"
              :disabled="busy !== null"
              @click="startNaming(row)"
            />
            <PrksButton
              v-if="!row.current"
              :id="`prks-account-end-${row.id}`"
              icon="log-out"
              :aria-current="selected === row.id"
              aria-controls="prks-account-sessions-form"
              variant="secondary"
              :aria-label="endLabel(row)"
              :busy="busy === row.id"
              :busy-label="t('settings.account.ending')"
              :disabled="busy !== null"
              @click="end(row.id)"
            >
              {{ t('settings.account.endOne') }}
            </PrksButton>
          </div>
        </li>
      </ul>
      <p v-if="others.length === 0" class="prks-settings-hint">{{ t('settings.account.noOthers') }}</p>
      <form v-else id="prks-account-sessions-form" data-prks-escape-scope novalidate @submit.prevent="end(selected ?? 'others')">
        <p v-if="selectedSession" class="prks-settings-hint">{{ selectedLabel }}</p>
        <PrksField :label="t('settings.account.sessionsPassword')" for-id="prks-account-sessions-current" :error="passwordError">
          <template #default="{ labelledBy, describedBy }">
            <input
              id="prks-account-sessions-current"
              ref="passwordField"
              :readonly="busy !== null"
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
            :id="selected ? 'prks-account-end-selected' : 'prks-account-end-others'"
            type="submit"
            variant="secondary"
            :busy="busy === (selected ?? 'others')"
            :busy-label="t('settings.account.ending')"
            :disabled="busy !== null"
          >
            {{ selected ? t('settings.account.endOne') : t('settings.account.endOthers') }}
          </PrksButton>
          <PrksButton v-if="selected" data-prks-escape-cancel :disabled="busy !== null" @click="cancelTarget">{{ t('common.action.cancel') }}</PrksButton>
        </div>
      </form>
    </template>
    <PrksInlineMessage v-if="formError" tone="error" status>{{ formError }}</PrksInlineMessage>
    <PrksInlineMessage v-if="status" status>{{ status }}</PrksInlineMessage>
    <p class="prks-sr-only" role="status">{{ selectedLabel }}</p>
  </section>
</template>
