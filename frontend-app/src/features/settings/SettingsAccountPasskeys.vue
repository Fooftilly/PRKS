<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useQuery, useQueryClient } from '@tanstack/vue-query'
import { formatters, t } from '../../i18n'
import {
  ChangeUnconfirmed,
  addPasskey,
  factorErrorMessage,
  listFactors,
  newRecoveryCodes,
  removePasskey,
  renamePasskey,
  type AccountPasskey,
} from '../../api/passkeys'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import { prksQueryKeys } from '../../query/keys'
import { refreshAccount, rereadOnReturn } from './accountRefresh'
import { settingsActiveCategory, settingsCloseCount, settingsOpenCount } from './navigation'
import { retryWithFocus } from './retryFocus'

/**
 * Passkeys and recovery codes (#1782): add, rename and remove passkeys, and
 * replace the recovery codes. Adding, removing and new codes need a step-up:
 * the browser asks for a passkey first when the last one is older than five
 * minutes. New codes show once and are forgotten when Settings closes.
 */
const queryClient = useQueryClient()
let readsStarted = 0
const list = useQuery({
  queryKey: prksQueryKeys.account.passkeys(),
  enabled: computed(() => settingsActiveCategory.value === 'account'),
  staleTime: 0,
  refetchOnWindowFocus: false,
  retry: false,
  // `started` orders each read against the codes on screen, and keeps an unchanged answer a new value.
  queryFn: async ({ signal }) => {
    const started = ++readsStarted
    return { ...(await listFactors(signal)), started }
  },
})

const busy = ref<string | null>(null)
const formError = ref('')
const status = ref('')
const newName = ref('')
const renaming = ref<string | null>(null)
const renameText = ref('')
const renameError = ref('')
const confirmingRemove = ref<string | null>(null)
const codes = ref<string[] | null>(null)
const codesSet = ref<string | null>(null)
const codesStatus = ref('')
let codesLogin = ''
const codesWarning = ref('')
let codesShownAfter = 0
let codesChecked = false
const confirmingCodes = ref(false)
// Until the list is read again, the rows and the recovery-code set may be older than the server.
const locked = computed(() => busy.value !== null || list.isFetching.value)
const codesLocked = computed(() => locked.value || list.isError.value)

const emit = defineEmits<{ controlReady: [] }>()

// Keep the set until a read after the codes confirmed it and nothing newer is pending or failed.
function retireCheckedSet(): void {
  if (codesChecked && !list.isFetching.value && !list.isError.value) codesSet.value = null
}

function forgetCodes(): void {
  codes.value = null
  codesStatus.value = ''
  window.prksForgetPrintedRecoveryCodes?.()
}

function reset(): void {
  forgetCodes()
  retireCheckedSet()
  confirmingCodes.value = false
  confirmingRemove.value = null
  focusAfterAction = null
  renaming.value = null
  formError.value = ''
  status.value = ''
}

rereadOnReturn(queryClient, prksQueryKeys.account.passkeys(), list)
watch([settingsOpenCount, settingsCloseCount], reset)

// New codes that a later replacement made worthless must not be trusted, also after the holder
// saved them. Only a read started after the codes arrived can tell: an earlier one may predate
// their own set.
watch(() => list.data.value, (data) => {
  if (!codesSet.value || !data || data.started <= codesShownAfter) return
  if (data.recoveryCodesSet === codesSet.value) {
    codesChecked = true
    if (!codes.value) codesSet.value = null
    return
  }
  codesSet.value = null
  const focused = document.activeElement?.id === 'prks-recovery-codes-saved'
  forgetCodes()
  if (status.value === t('settings.passkeys.codesMade')) status.value = ''
  codesWarning.value = t('settings.passkeys.codesReplaced')
  if (focused) focusSoon('prks-recovery-codes-new')
})

const passkeys = computed<AccountPasskey[]>(() => list.data.value?.passkeys ?? [])
const onlyOne = computed(() => passkeys.value.length <= 1)
watch(passkeys, (keys) => {
  if (confirmingRemove.value && (onlyOne.value || !keys.some((key) => key.id === confirmingRemove.value))) {
    confirmingRemove.value = null
  }
})

let focusAfterAction: string | null = null

/**
 * Focus the control that took the place of the one just used, once it
 * renders. Disabled controls cannot take focus, so the focus waits until
 * the action and the read after it end.
 */
function focusSoon(id: string): void {
  if (locked.value) {
    focusAfterAction = id
    return
  }
  void nextTick(() => document.getElementById(id)?.focus())
}
watch(locked, (now) => {
  if (now) return
  emit('controlReady')
  const focus = focusAfterAction
  if (!focus) return
  focusAfterAction = null
  focusSoon(focus)
}, { flush: 'post' })

function openRemove(key: AccountPasskey): void {
  confirmingRemove.value = key.id
  focusSoon(`prks-passkey-remove-confirm-${key.id}`)
}

function closeRemove(key: AccountPasskey): void {
  confirmingRemove.value = null
  focusSoon(`prks-passkey-remove-${key.id}`)
}

function closeRename(key: AccountPasskey): void {
  renaming.value = null
  focusSoon(`prks-passkey-rename-${key.id}`)
}

function openCodes(): void {
  codesWarning.value = ''
  confirmingCodes.value = true
  focusSoon('prks-recovery-codes-confirm')
}

function closeCodes(): void {
  forgetCodes()
  retireCheckedSet()
  confirmingCodes.value = false
  focusSoon(list.isError.value ? 'prks-account-passkeys-retry' : 'prks-recovery-codes-new')
}

function when(value: string | null): string {
  return value ? formatters().dateTime(value) || value : t('settings.passkeys.neverUsed')
}

/**
 * Run one action. An answer that arrives after Settings closed shows
 * nothing, so the recovery codes never wait in a closed window.
 */
async function act(key: string, run: (current: () => boolean) => Promise<string>): Promise<void> {
  if (locked.value) return
  busy.value = key
  formError.value = ''
  status.value = ''
  const visit = () => settingsOpenCount.value + settingsCloseCount.value
  const started = visit()
  const current = () => visit() === started
  try {
    const message = await run(current)
    if (current()) status.value = message
  } catch (error) {
    if (current()) formError.value = factorErrorMessage(error)
  } finally {
    // The controls wait for the new read: after a lost answer only it shows what the server kept.
    // A passkey change can leave other sessions signed in, so the sessions panel reads again too.
    busy.value = 'refresh'
    await refreshAccount(queryClient)
    busy.value = null
  }
}

function add(): void {
  void act('add', async (current) => {
    const added = await addPasskey(newName.value)
    if (current()) newName.value = ''
    return t('settings.passkeys.added', { name: added.name })
  })
}

function startRename(key: AccountPasskey): void {
  renaming.value = key.id
  renameText.value = key.name
  renameError.value = ''
  focusSoon(`prks-passkey-name-${key.id}`)
}

function saveRename(key: AccountPasskey): void {
  const name = renameText.value.trim()
  renameError.value = name ? '' : t('settings.passkeys.enterName')
  if (!name) return
  void act(`rename:${key.id}`, async (current) => {
    let renamed: AccountPasskey
    try {
      renamed = await renamePasskey(key.id, name)
    } catch (error) {
      // The refreshed row, not the draft, shows which name the server kept.
      if (error instanceof ChangeUnconfirmed && current()) closeRename(key)
      throw error
    }
    if (current()) closeRename(key)
    return t('settings.passkeys.renamed', { name: renamed.name })
  })
}

function remove(key: AccountPasskey): void {
  void act(`remove:${key.id}`, async (current) => {
    await removePasskey(key.id)
    if (current()) {
      confirmingRemove.value = null
      const neighbor = passkeys.value.find((other) => other.id !== key.id)
      focusSoon(neighbor ? `prks-passkey-rename-${neighbor.id}` : 'prks-passkey-add')
    }
    return t('settings.passkeys.removed', { name: key.name })
  })
}

function replaceCodes(): void {
  if (codesLocked.value) return
  void act('codes', async (current) => {
    // This replacement retires any earlier codes, so only its own set is checked from here on.
    codesSet.value = null
    const made = await newRecoveryCodes(list.data.value?.recoveryCodesSet ?? null)
    if (current()) {
      codes.value = made.codes
      codesLogin = made.login
      codesSet.value = made.set
      codesChecked = false
      codesShownAfter = readsStarted
      confirmingCodes.value = false
      focusSoon('prks-recovery-codes-saved')
    }
    return t('settings.passkeys.codesMade')
  })
}

async function copyCodes(): Promise<void> {
  const shown = codes.value
  if (!shown) return
  codesStatus.value = ''
  let message: string
  try {
    if (!window.prksCopyRecoveryCodes) throw new Error('sign-in.js is not loaded')
    await window.prksCopyRecoveryCodes(shown)
    message = t('account.recoveryCodes.copied')
  } catch {
    message = t('account.recoveryCodes.copyFailed')
  }
  if (codes.value === shown) codesStatus.value = message
}

function downloadCodes(): void {
  codesStatus.value = ''
  if (codes.value) window.prksDownloadRecoveryCodes?.(codes.value, codesLogin)
}

function printCodes(): void {
  codesStatus.value = ''
  if (codes.value) window.prksPrintRecoveryCodes?.(codes.value, codesLogin)
}
</script>

<template>
  <section class="prks-settings-section" aria-labelledby="prks-settings-passkeys-heading">
    <PrksSectionHeader id="prks-settings-passkeys-heading">{{ t('settings.passkeys.heading') }}</PrksSectionHeader>
    <template v-if="list.isError.value">
      <PrksInlineMessage tone="error" status>{{ t('settings.passkeys.loadFailed') }}</PrksInlineMessage>
      <PrksButton id="prks-account-passkeys-retry" variant="secondary" @click="retryWithFocus($event, list.refetch)">{{ t('settings.account.retry') }}</PrksButton>
    </template>
    <p v-else-if="list.isPending.value" class="prks-settings-hint" aria-live="polite">{{ t('settings.passkeys.loading') }}</p>
    <template v-else>
      <p class="prks-settings-hint">{{ t('settings.passkeys.hint') }}</p>
      <p v-if="busy === 'refresh' || list.isFetching.value" id="prks-account-passkeys-refreshing" class="prks-settings-hint" aria-live="polite">
        {{ t('settings.passkeys.refreshing') }}
      </p>
      <ul id="prks-account-passkeys" class="prks-account-sessions">
        <li v-for="key in passkeys" :key="key.id" class="prks-account-sessions__row" :data-passkey-id="key.id">
          <form
            v-if="renaming === key.id"
            data-prks-escape-scope
            class="prks-account-sessions__facts"
            novalidate
            @submit.prevent="saveRename(key)"
          >
            <PrksField :label="t('settings.passkeys.name')" :for-id="`prks-passkey-name-${key.id}`" :error="renameError">
              <template #default="{ labelledBy, describedBy }">
                <input
                  :id="`prks-passkey-name-${key.id}`"
                  v-model="renameText"
                  :aria-labelledby="labelledBy"
                  :aria-describedby="describedBy"
                  class="prks-input"
                  maxlength="100"
                  :disabled="locked"
                  :aria-invalid="renameError ? 'true' : 'false'"
                />
              </template>
            </PrksField>
            <div class="prks-form-actions">
              <PrksButton
                type="submit"
                variant="primary"
                :busy="busy === `rename:${key.id}`"
                :busy-label="t('settings.passkeys.saving')"
                :disabled="locked"
              >
                {{ t('settings.passkeys.save') }}
              </PrksButton>
              <PrksButton variant="ghost" data-prks-escape-cancel :disabled="locked" @click="closeRename(key)">{{ t('settings.passkeys.cancel') }}</PrksButton>
            </div>
          </form>
          <template v-else>
            <div class="prks-account-sessions__facts">
              <strong>{{ key.name }}</strong>
              <span>{{ t('settings.passkeys.addedAt', { time: when(key.createdAt) }) }}</span>
              <span class="prks-account-sessions__note">{{ t('settings.passkeys.lastUsedAt', { time: when(key.lastUsedAt) }) }}</span>
            </div>
            <div v-if="confirmingRemove === key.id" class="prks-form-actions" data-prks-escape-scope>
              <span>{{ t('settings.passkeys.removeConfirm', { name: key.name }) }}</span>
              <PrksButton
                :id="`prks-passkey-remove-confirm-${key.id}`"
                variant="danger"
                :busy="busy === `remove:${key.id}`"
                :busy-label="t('settings.passkeys.removing')"
                :disabled="locked || onlyOne"
                @click="remove(key)"
              >
                {{ t('settings.passkeys.remove') }}
              </PrksButton>
              <PrksButton variant="ghost" data-prks-escape-cancel :disabled="locked" @click="closeRemove(key)">{{ t('settings.passkeys.cancel') }}</PrksButton>
            </div>
            <div v-else class="prks-form-actions">
              <PrksButton
                :id="`prks-passkey-rename-${key.id}`"
                icon="pencil"
                :compact-label="t('settings.passkeys.rename')"
                variant="secondary"
                :aria-label="t('settings.passkeys.renameLabel', { name: key.name })"
                :disabled="locked"
                @click="startRename(key)"
              />
              <PrksButton
                :id="`prks-passkey-remove-${key.id}`"
                icon="trash"
                :compact-label="t('settings.passkeys.remove')"
                variant="quiet-danger"
                :aria-label="t('settings.passkeys.removeLabel', { name: key.name })"
                :disabled="locked || onlyOne"
                @click="openRemove(key)"
              />
            </div>
          </template>
        </li>
      </ul>
      <p v-if="onlyOne" class="prks-settings-hint">{{ t('settings.passkeys.lastHint') }}</p>
      <form id="prks-passkey-add-form" novalidate @submit.prevent="add">
        <PrksField :label="t('settings.passkeys.newName')" for-id="prks-passkey-new-name" :help="t('settings.passkeys.newNameHelp')">
          <template #default="{ labelledBy, describedBy }">
            <input
              id="prks-passkey-new-name"
              v-model="newName"
              @vue:mounted="emit('controlReady')"
              :aria-labelledby="labelledBy"
              :aria-describedby="describedBy"
              class="prks-input"
              maxlength="100"
              :disabled="locked"
            />
          </template>
        </PrksField>
        <div class="prks-form-actions">
          <PrksButton id="prks-passkey-add" type="submit" variant="secondary" :busy="busy === 'add'" :busy-label="t('settings.passkeys.adding')" :disabled="locked">
            {{ t('settings.passkeys.add') }}
          </PrksButton>
        </div>
      </form>
    </template>
  </section>
  <section v-if="list.data.value" class="prks-settings-section" aria-labelledby="prks-settings-recovery-codes-heading">
    <PrksSectionHeader id="prks-settings-recovery-codes-heading" @vue:mounted="emit('controlReady')">{{ t('settings.passkeys.codesHeading') }}</PrksSectionHeader>
    <PrksInlineMessage v-if="codesWarning" id="prks-recovery-codes-replaced" tone="warning" status>{{ codesWarning }}</PrksInlineMessage>
    <p v-if="!list.isError.value" id="prks-recovery-codes-left" class="prks-settings-hint">
      {{ t('settings.passkeys.codesLeft', { count: list.data.value.recoveryCodesLeft }) }}
    </p>
    <template v-if="codes">
      <p class="prks-settings-hint">{{ t('settings.passkeys.codesShownOnce') }}</p>
      <ul id="prks-account-recovery-codes" class="prks-recovery-codes" translate="no">
        <li v-for="code in codes" :key="code">{{ code }}</li>
      </ul>
      <div class="prks-form-actions">
        <PrksButton id="prks-recovery-codes-copy" variant="secondary" @click="copyCodes">{{ t('account.recoveryCodes.copy') }}</PrksButton>
        <PrksButton id="prks-recovery-codes-download" variant="secondary" @click="downloadCodes">{{ t('account.recoveryCodes.download') }}</PrksButton>
        <PrksButton id="prks-recovery-codes-print" variant="secondary" @click="printCodes">{{ t('account.recoveryCodes.print') }}</PrksButton>
      </div>
      <p id="prks-recovery-codes-status" class="prks-settings-hint" role="status">{{ codesStatus }}</p>
      <div class="prks-form-actions">
        <PrksButton id="prks-recovery-codes-saved" variant="primary" @click="closeCodes">{{ t('settings.passkeys.codesSaved') }}</PrksButton>
      </div>
    </template>
    <div v-else-if="confirmingCodes" class="prks-form-actions" data-prks-escape-scope>
      <span>{{ t('settings.passkeys.codesConfirm') }}</span>
      <PrksButton
        id="prks-recovery-codes-confirm"
        variant="danger"
        :busy="busy === 'codes'"
        :busy-label="t('settings.passkeys.making')"
        :disabled="codesLocked"
        @click="replaceCodes"
      >
        {{ t('settings.passkeys.makeCodes') }}
      </PrksButton>
      <PrksButton id="prks-recovery-codes-cancel" variant="ghost" data-prks-escape-cancel :disabled="locked" @click="closeCodes">{{ t('settings.passkeys.cancel') }}</PrksButton>
    </div>
    <div v-else class="prks-form-actions">
      <PrksButton id="prks-recovery-codes-new" variant="secondary" :disabled="codesLocked" @click="openCodes">
        {{ t('settings.passkeys.makeCodes') }}
      </PrksButton>
    </div>
  </section>
  <PrksInlineMessage v-if="formError" tone="error" status>{{ formError }}</PrksInlineMessage>
  <PrksInlineMessage v-if="status" status>{{ status }}</PrksInlineMessage>
</template>
