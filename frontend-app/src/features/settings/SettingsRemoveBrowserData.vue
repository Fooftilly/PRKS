<script setup lang="ts">
import { computed, nextTick, ref, watch, type Ref } from 'vue'
import { t } from '../../i18n'
import { readUnsentWork, signOutAndRemoveData, type UnsentWork } from '../../api/account'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { activateSettingsCategory, settingsOpenCount } from './navigation'

/**
 * Sign out and remove this account's data from this browser (#1784). It asks first, inside the
 * section, and names what was not sent: removing deletes it, so the user sends, copies or
 * discards it on purpose.
 */
const props = defineProps<{ disabled?: boolean }>()
const emit = defineEmits<{ busy: [busy: boolean] }>()

type Step = 'idle' | 'checking' | 'asking' | 'removing' | 'kept'
const step = ref<Step>('idle')
const unsent = ref<UnsentWork>({ changes: 0, drafts: 0 })
const failed = ref('')
const confirmButton = ref<InstanceType<typeof PrksButton> | null>(null)
const openButton = ref<InstanceType<typeof PrksButton> | null>(null)
let asked = 0

const unknown = computed(() => unsent.value.changes === null || unsent.value.drafts === null)
const holdsUnsent = computed(() => unknown.value || (unsent.value.changes ?? 0) + (unsent.value.drafts ?? 0) > 0)

watch(step, (value) => emit('busy', value === 'checking' || value === 'removing'))
watch(settingsOpenCount, () => {
  if (step.value === 'asking' || step.value === 'checking') close()
})

function focusButton(button: Ref<InstanceType<typeof PrksButton> | null>): void {
  void nextTick(() => (button.value?.$el as HTMLElement | undefined)?.focus())
}

async function open(): Promise<void> {
  if (step.value !== 'idle') return
  failed.value = ''
  step.value = 'checking'
  const at = ++asked
  const work = await readUnsentWork()
  if (at !== asked || step.value !== 'checking') return
  unsent.value = work
  step.value = 'asking'
  focusButton(confirmButton)
}

function close(): void {
  asked += 1
  step.value = 'idle'
  focusButton(openButton)
}

function review(): void {
  close()
  activateSettingsCategory('diagnostics', { focusTab: true })
}

async function remove(): Promise<void> {
  if (step.value !== 'asking') return
  step.value = 'removing'
  try {
    const removal = await signOutAndRemoveData()
    if (!removal) step.value = 'asking'
    else if (!removal.removed) step.value = 'kept'
  } catch {
    failed.value = t('shell.signOut.failed')
    step.value = 'asking'
  }
}

function continueToSignIn(): void {
  window.location.reload()
}
</script>

<template>
  <div>
    <PrksButton
      v-if="step === 'idle' || step === 'checking'"
      id="prks-account-remove-data"
      ref="openButton"
      icon="trash-2"
      variant="quiet-danger"
      :busy="step === 'checking'"
      :busy-label="t('settings.account.removeData.checking')"
      :disabled="props.disabled"
      @click="open"
    >
      {{ t('settings.account.removeData.action') }}
    </PrksButton>
    <div
      v-else-if="step === 'asking' || step === 'removing'"
      id="prks-account-remove-data-ask"
      role="group"
      :aria-label="t('settings.account.removeData.action')"
      data-prks-escape-scope
    >
      <p class="prks-settings-hint">{{ t('settings.account.removeData.intro') }}</p>
      <template v-if="holdsUnsent">
        <p v-if="unknown" class="prks-settings-hint" data-remove-data-unknown>{{ t('settings.account.removeData.unknown') }}</p>
        <template v-else>
          <p v-if="unsent.changes" class="prks-settings-hint" data-remove-data-changes>
            {{ t('settings.account.removeData.changes', { count: unsent.changes }) }}
          </p>
          <p v-if="unsent.drafts" class="prks-settings-hint" data-remove-data-drafts>
            {{ t('settings.account.removeData.drafts', { count: unsent.drafts }) }}
          </p>
        </template>
        <p class="prks-settings-hint">{{ t('settings.account.removeData.deletes') }}</p>
      </template>
      <PrksInlineMessage v-if="failed" tone="error" status>{{ failed }}</PrksInlineMessage>
      <div class="prks-form-actions">
        <PrksButton
          id="prks-account-remove-data-confirm"
          ref="confirmButton"
          variant="danger"
          :busy="step === 'removing'"
          :busy-label="t('settings.account.removeData.removing')"
          @click="remove"
        >
          {{ holdsUnsent ? t('settings.account.removeData.confirmUnsent') : t('settings.account.removeData.confirm') }}
        </PrksButton>
        <PrksButton
          v-if="holdsUnsent"
          id="prks-account-remove-data-review"
          variant="secondary"
          :disabled="step === 'removing'"
          @click="review"
        >
          {{ t('settings.account.removeData.review') }}
        </PrksButton>
        <PrksButton variant="ghost" data-prks-escape-cancel :disabled="step === 'removing'" @click="close">
          {{ t('common.action.cancel') }}
        </PrksButton>
      </div>
    </div>
    <template v-else>
      <PrksInlineMessage id="prks-account-remove-data-kept" tone="error" status>{{ t('settings.account.removeData.kept') }}</PrksInlineMessage>
      <div class="prks-form-actions">
        <PrksButton id="prks-account-remove-data-continue" variant="primary" @click="continueToSignIn">
          {{ t('settings.account.removeData.continue') }}
        </PrksButton>
      </div>
    </template>
  </div>
</template>
