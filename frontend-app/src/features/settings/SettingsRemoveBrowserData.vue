<script setup lang="ts">
import { computed, nextTick, ref, watch, type Ref } from 'vue'
import { t } from '../../i18n'
import { deviceTrust, readUnsentWork, signOutAndRemoveData, type UnsentWork } from '../../api/account'
import PrksButton from '../../components/PrksButton.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import { keepInView } from './keep-in-view'
import { activateSettingsCategory, settingsOpenCount, settingsSignOutRequested } from './navigation'

/**
 * Sign out and remove this account's data from this browser (#1784). It asks first, inside the
 * section, and names what was not sent: removing deletes it, so the user sends, copies or
 * discards it on purpose. It names the saved workspaces too: the server has no copy of them. On a
 * shared device (`shared`) this is the only sign-out: it asks only when something was not sent or
 * a workspace is saved, and also runs when the sign-out starts outside Settings.
 */
const props = defineProps<{ disabled?: boolean; shared?: boolean }>()
const emit = defineEmits<{ busy: [busy: boolean] }>()

type Step = 'idle' | 'checking' | 'asking' | 'removing' | 'kept'
const step = ref<Step>('idle')
const unsent = ref<UnsentWork>({ changes: [], drafts: [], workspaces: [] })
const failed = ref('')
const question = ref<HTMLElement | null>(null)
const openButton = ref<InstanceType<typeof PrksButton> | null>(null)
let asked = 0

const unknown = computed(() => unsent.value.changes === null || unsent.value.drafts === null)
const changes = computed(() => unsent.value.changes?.length ?? 0)
const drafts = computed(() => unsent.value.drafts?.length ?? 0)
const holdsUnsent = computed(() => unknown.value || changes.value + drafts.value > 0)
const workspacesUnknown = computed(() => unsent.value.workspaces === null)
const workspaces = computed(() => unsent.value.workspaces?.length ?? 0)
const holdsWorkspaces = computed(() => workspacesUnknown.value || workspaces.value > 0)
const asks = computed(() => holdsUnsent.value || holdsWorkspaces.value)
/** Unsent work appeared, or became readable, after the question opened; the user sees the new counts and confirms again. */
const grew = ref(false)

watch(step, (value) => emit('busy', value === 'checking' || value === 'removing'))
watch(settingsOpenCount, () => {
  if (step.value === 'asking' || step.value === 'checking') close()
})
watch(
  () => settingsSignOutRequested.value && props.shared,
  (requested) => {
    if (!requested) return
    settingsSignOutRequested.value = false
    void open()
  },
  { immediate: true },
)

function focusButton(button: Ref<InstanceType<typeof PrksButton> | null>): void {
  void nextTick(() => (button.value?.$el as HTMLElement | undefined)?.focus())
}

/** The question takes focus, not its danger button: the sections above it may still be loading
 * and push it out of view, and Enter must never confirm a removal the user has not seen. */
function focusQuestion(): void {
  void nextTick(() => {
    const group = question.value
    if (!group) return
    group.focus({ preventScroll: true })
    keepInView(group, document.getElementById('prks-settings-panel-account'), 'nearest')
  })
}

async function open(): Promise<void> {
  if (step.value !== 'idle') return
  failed.value = ''
  grew.value = false
  step.value = 'checking'
  const at = ++asked
  const work = await readUnsentWork()
  if (at !== asked || step.value !== 'checking') return
  unsent.value = work
  step.value = 'asking'
  // Another tab can record this browser as trusted after the section read it: then it asks.
  if (props.shared && !asks.value && (await deviceTrust()) !== 'trusted') {
    if (at !== asked || step.value !== 'asking') return
    await remove()
    return
  }
  focusQuestion()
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
  failed.value = ''
  try {
    const outcome = await signOutAndRemoveData(unsent.value)
    if (outcome.status === 'changed') {
      unsent.value = outcome.unsent
      grew.value = true
      step.value = 'asking'
      focusQuestion()
    } else if (outcome.status === 'refused') {
      step.value = 'asking'
      focusQuestion()
    } else if (!outcome.removal.removed) step.value = 'kept'
  } catch (error) {
    failed.value = error instanceof Error && error.message === 'scope_changed'
      ? t('settings.account.removeData.otherAccount')
      : t('shell.signOut.failed')
    step.value = 'asking'
    focusQuestion()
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
      {{ props.shared ? t('settings.account.signOutHere') : t('settings.account.removeData.action') }}
    </PrksButton>
    <div
      v-else-if="step === 'asking' || step === 'removing'"
      id="prks-account-remove-data-ask"
      ref="question"
      tabindex="-1"
      role="group"
      :aria-label="props.shared ? t('settings.account.signOutHere') : t('settings.account.removeData.action')"
      data-prks-escape-scope
    >
      <p class="prks-settings-hint">
        {{ props.shared ? t('settings.account.removeData.sharedIntro') : t('settings.account.removeData.intro') }}
      </p>
      <PrksInlineMessage v-if="grew" tone="warning" status data-remove-data-grew>{{ t('settings.account.removeData.grew') }}</PrksInlineMessage>
      <template v-if="holdsUnsent">
        <p v-if="changes" class="prks-settings-hint" data-remove-data-changes>
          {{ t('settings.account.removeData.changes', { count: changes }) }}
        </p>
        <p v-if="drafts" class="prks-settings-hint" data-remove-data-drafts>
          {{ t('settings.account.removeData.drafts', { count: drafts }) }}
        </p>
        <p v-if="unknown" class="prks-settings-hint" data-remove-data-unknown>{{ t('settings.account.removeData.unknown') }}</p>
        <p class="prks-settings-hint">{{ t('settings.account.removeData.deletes') }}</p>
      </template>
      <template v-if="holdsWorkspaces">
        <p v-if="workspaces" class="prks-settings-hint" data-remove-data-workspaces>
          {{ t('settings.account.removeData.workspaces', { count: workspaces }) }}
        </p>
        <p v-if="workspacesUnknown" class="prks-settings-hint" data-remove-data-workspaces-unknown>
          {{ t('settings.account.removeData.workspacesUnknown') }}
        </p>
        <p class="prks-settings-hint">{{ t('settings.account.removeData.deletesWorkspaces') }}</p>
      </template>
      <PrksInlineMessage v-if="failed" tone="error" status>{{ failed }}</PrksInlineMessage>
      <div class="prks-form-actions">
        <PrksButton
          id="prks-account-remove-data-confirm"
          variant="danger"
          :busy="step === 'removing'"
          :busy-label="t('settings.account.removeData.removing')"
          @click="remove"
        >
          {{
            holdsUnsent
              ? t('settings.account.removeData.confirmUnsent')
              : holdsWorkspaces
                ? t('settings.account.removeData.confirmWorkspaces')
                : t('settings.account.removeData.confirm')
          }}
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
