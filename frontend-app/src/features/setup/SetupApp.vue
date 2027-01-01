<script setup lang="ts">
/**
 * First-run setup (#612): the page a web process serves while it waits for
 * setup (frontend/setup.html, backend/api/setup.py).
 *
 * Five short steps: the setup token, the owner account and Library, a review
 * with Create Library, the owner's passkey, then the recovery codes. Nothing is
 * written before Create Library. The token is the
 * claim: without the one the operator issued, nothing happens, and once
 * setup is done no token opens it again. A refused token returns to step 1;
 * any other refusal stays on the review with the reason. After Create Library
 * the page waits for PRKS to switch over to the application, spends the
 * owner's one-time code on a passkey with the password still in this page, and
 * opens the application. A page that closes before that leaves the code to the
 * sign-in page, which has to ask for the password again.
 *
 * When the server says the Library folder is still choosable (#720), the
 * token step offers "Use a different folder": with the same token, PRKS
 * records the folder for its next start, and setup waits until PRKS has
 * restarted on it.
 *
 * Messages are fixed text chosen by the server's code. A token or password is
 * never logged, echoed or kept after the page leaves.
 */
import { newPasswordProblem, passwordRefusalMessage } from '../account/password-policy'
import { t } from '../../i18n'
import I18nText from '../../i18n/I18nText'
import { computed, nextTick, onMounted, ref } from 'vue'
import ReadingRoom from '../reading-room/ReadingRoom.vue'
import RecoveryCodes from '../account/RecoveryCodes.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksField from '../../components/PrksField.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksState from '../../components/PrksState.vue'
import {
  DEFAULT_LIBRARY_NAME,
  TOKEN_PATTERN,
  chooseFolder,
  createOwnerPasskey,
  handOffSetupCode,
  readSetupState,
  submitSetup,
  waitForApplication,
  type ApplicationAnswer,
  type ChooseFolderResult,
  type SetupResult,
  type SetupStorage,
} from './setup-service'

type Step = 'loading' | 'unreachable' | 'token' | 'account' | 'review' | 'passkey' | 'codes' | 'opening' | 'opened' | 'stuck' | 'restart'

const props = withDefaults(
  defineProps<{
    /** Navigates to the application; tests replace it. */
    openApplication?: () => void
    wait?: () => Promise<ApplicationAnswer | null>
  }>(),
  {
    openApplication: () => window.location.assign('/'),
    wait: () => waitForApplication(),
  },
)

const STEPS = ['token', 'account', 'review', 'passkey', 'codes'] as const

const DATA_ROOT = 'DATA_ROOT'
const OWNER_LOGIN = 'OWNER_LOGIN'

/** `text` as one POSIX shell argument. */
function shellArgument(text: string): string {
  return /^[\w.@+-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`
}

const TOKEN_COMMAND = `python prks_app.py admin bootstrap issue-token --root ${DATA_ROOT}`

const step = ref<Step>('loading')
const token = ref('')
const login = ref('')
const displayName = ref('')
const password = ref('')
const passwordAgain = ref('')
const libraryName = ref(DEFAULT_LIBRARY_NAME)
const tokenError = ref('')
const loginError = ref('')
const passwordError = ref('')
const passwordAgainError = ref('')
const libraryError = ref('')
const displayNameError = ref('')
const finishError = ref('')
const busy = ref(false)
const unsentCode = ref('')
const codeUnavailable = ref(false)
const codeExpired = ref(false)
// The owner's one-time code until a passkey spends it.
const setupCode = ref('')
const passkeyError = ref('')
const recoveryCodes = ref<string[]>([])
const recoveryLogin = ref('')
// A setup answer may have been lost after setup committed it, code and all.
const answerLost = ref(false)
const codeLost = ref(false)
// The logins of submissions whose answer was lost: any of them may be the owner PRKS created.
const lostLogins = ref<string[]>([])
const resumed = ref(false)
const storage = ref<SetupStorage>('fixed')
const folder = ref('')
const folderError = ref('')
const chosenFolder = ref('')
const choosing = ref(false)
const heading = ref<HTMLElement | null>(null)

const stepIndex = computed(() => STEPS.findIndex((name) => name === step.value))
const stepNames = computed(() => [
  t('setup.steps.token'), t('setup.steps.account'), t('setup.steps.review'), t('setup.steps.passkey'), t('setup.steps.codes'),
])
const codeProblem = computed(() => {
  if (codeLost.value) return { id: 'setup-code-lost', text: t('setup.codeLost', { dataRoot: DATA_ROOT }) }
  if (codeUnavailable.value) return { id: 'setup-code-unavailable', text: t('setup.codeUnavailable', { dataRoot: DATA_ROOT }) }
  if (codeExpired.value) return { id: 'setup-code-expired', text: t('setup.codeExpired', { dataRoot: DATA_ROOT }) }
  return null
})
const shownDisplayName = computed(() => displayName.value.trim() || login.value.trim())
const resetLogin = computed(() => {
  if (lostLogins.value.length > 1) return OWNER_LOGIN
  return shellArgument(lostLogins.value[0] ?? login.value.trim())
})
const resetCommand = computed(
  () => `python prks_app.py admin reset-passkeys --root ${DATA_ROOT} -- ${resetLogin.value}`,
)
// A testing instance refuses an admin command without --testing (testing_mismatch).
const testingResetCommand = computed(
  () => `python prks_app.py admin reset-passkeys --root ${DATA_ROOT} --testing -- ${resetLogin.value}`,
)
const shownLibraryName = computed(() => libraryName.value.trim() || DEFAULT_LIBRARY_NAME)

async function focusHeading(): Promise<void> {
  await nextTick()
  heading.value?.focus()
}

async function go(next: Step): Promise<void> {
  step.value = next
  await focusHeading()
}

async function opening(): Promise<void> {
  await go('opening')
  const answer = await props.wait()
  if (answer !== null) {
    if (setupCode.value && password.value && answer === 'sign-in') {
      await go('passkey')
      return
    }
    codeLost.value = answerLost.value && answer === 'sign-in' && !unsentCode.value && !codeUnavailable.value
    if (unsentCode.value || codeUnavailable.value || codeLost.value) {
      await go('opened')
      return
    }
    props.openApplication()
    return
  }
  // No answer tells whether the code is needed, so the stuck page offers the recovery.
  codeLost.value = answerLost.value && !unsentCode.value && !codeUnavailable.value
  await go('stuck')
}

async function load(): Promise<void> {
  step.value = 'loading'
  const status = await readSetupState()
  if (status === null) {
    await go('unreachable')
    return
  }
  if (status.state === 'ready') {
    await opening()
    return
  }
  storage.value = status.storage
  if (status.storage === 'restart_required') {
    await go('restart')
    return
  }
  resumed.value = status.state === 'bootstrapping'
  await go('token')
}

function checkToken(): boolean {
  const value = token.value.trim()
  tokenError.value = !value
    ? t('setup.error.enterToken')
    : TOKEN_PATTERN.test(value)
      ? ''
      : t('setup.error.notToken')
  return !tokenError.value
}

function checkAccount(): boolean {
  loginError.value = login.value.trim() ? '' : t('setup.error.enterLogin')
  passwordError.value = newPasswordProblem(password.value)
  passwordAgainError.value =
    password.value && password.value !== passwordAgain.value ? t('setup.error.passwordsDiffer') : ''
  libraryError.value = ''
  displayNameError.value = ''
  return !loginError.value && !passwordError.value && !passwordAgainError.value
}

function tokenNext(): void {
  if (checkToken()) void go('account')
}

function accountNext(): void {
  if (checkAccount()) void go('review')
}

function messageFor(result: Extract<SetupResult, { ok: false }>): string {
  switch (result.error) {
    case 'bootstrap_token_invalid':
      return t('setup.error.tokenInvalid')
    case 'bootstrap_token_expired':
      return t('setup.error.tokenExpired')
    case 'bootstrap_token_malformed':
      return t('setup.error.notToken')
    case 'too_many_attempts':
      return result.retryAfter
        ? t('setup.error.retryIn', { count: result.retryAfter })
        : t('setup.error.retryLater')
    case 'setup_busy':
      return t('setup.error.busy')
    case 'already_ready':
      return t('setup.error.alreadyReady')
    case 'origin_not_allowed':
      return t('setup.error.origin')
    case 'setup_refused':
      return result.message ?? t('setup.error.refused')
    case 'unreachable':
    case 'unavailable':
      return t('setup.error.unreachable')
    default:
      return t('setup.error.failed')
  }
}

function folderMessage(result: Extract<ChooseFolderResult, { ok: false }>): string {
  switch (result.error) {
    case 'storage_refused':
      return result.message ?? t('setup.error.folderRefused')
    case 'restart_required':
      return t('setup.error.folderChosen')
    case 'invalid_request':
      return t('setup.error.folderPath')
    default:
      return messageFor(result as Extract<SetupResult, { ok: false }>)
  }
}

async function useFolder(): Promise<void> {
  if (choosing.value) return
  folderError.value = ''
  if (!checkToken()) return
  if (!folder.value.trim()) {
    folderError.value = 'Enter the full path of a folder on the computer that runs PRKS.'
    return
  }
  choosing.value = true
  try {
    const result = await chooseFolder({ token: token.value, folder: folder.value })
    if (result.ok) {
      chosenFolder.value = result.folder
      storage.value = 'restart_required'
      await go('restart')
      return
    }
    if (result.error.startsWith('bootstrap_token_')) {
      tokenError.value = messageFor(result as Extract<SetupResult, { ok: false }>)
      return
    }
    if (result.error === 'restart_required') {
      storage.value = 'restart_required'
      await go('restart')
      return
    }
    folderError.value = folderMessage(result)
  } finally {
    choosing.value = false
  }
}

function fieldError(result: Extract<SetupResult, { ok: false }>): boolean {
  if (result.error !== 'invalid_request') return false
  const tooLong = result.reason === 'too_long'
  switch (result.field) {
    case 'login':
      loginError.value = tooLong ? t('setup.error.loginTooLong') : t('setup.error.loginRefused')
      break
    case 'display_name':
      displayNameError.value = tooLong ? t('setup.error.displayNameTooLong') : t('setup.error.displayNameRefused')
      break
    case 'password':
      passwordError.value = passwordRefusalMessage(result.reason)
      break
    case 'library_name':
      libraryError.value = tooLong ? t('setup.error.libraryTooLong') : t('setup.error.libraryRefused')
      break
    default:
      return false
  }
  void go('account')
  return true
}

async function finish(): Promise<void> {
  if (busy.value) return
  busy.value = true
  finishError.value = ''
  const sentLogin = login.value.trim()
  try {
    const result = await submitSetup({
      token: token.value,
      login: login.value,
      displayName: displayName.value,
      password: password.value,
      libraryName: libraryName.value,
    })
    if (result.ok) {
      setupCode.value = result.setupCode ?? ''
      if (!setupCode.value) password.value = ''
      passwordAgain.value = ''
      token.value = ''
      answerLost.value = false
      lostLogins.value = []
      if (result.setupCode !== null && !handOffSetupCode(result.setupCode)) unsentCode.value = result.setupCode
      codeUnavailable.value = result.codeUnavailable
      await opening()
      return
    }
    // No answer from PRKS itself: setup may have committed before it was lost.
    if (['unreachable', 'unavailable', 'result_lost'].includes(result.error)) {
      answerLost.value = true
      if (!lostLogins.value.includes(sentLogin)) lostLogins.value = [...lostLogins.value, sentLogin]
    }
    if (result.error === 'result_lost' || result.error === 'already_ready') {
      password.value = ''
      passwordAgain.value = ''
      token.value = ''
      await opening()
      return
    }
    if (result.error === 'restart_required') {
      storage.value = 'restart_required'
      await go('restart')
      return
    }
    if (fieldError(result)) return
    if (result.error.startsWith('bootstrap_token_')) {
      tokenError.value = messageFor(result)
      await go('token')
      return
    }
    finishError.value = messageFor(result)
  } finally {
    busy.value = false
  }
}

async function createPasskey(): Promise<void> {
  if (busy.value) return
  busy.value = true
  passkeyError.value = ''
  try {
    const result = await createOwnerPasskey(setupCode.value, password.value)
    if (!result.ok) {
      if (result.error === 'result_lost') {
        // The sign-in page says what to do next, unless the browser refused to keep the spend.
        if (!unsentCode.value) {
          leave()
          return
        }
        password.value = ''
        setupCode.value = ''
        passkeyError.value = t('signIn.setupResultLost')
        await go('opened')
        return
      }
      if (result.error === 'setup_code_invalid') {
        password.value = ''
        setupCode.value = ''
        unsentCode.value = ''
        codeExpired.value = true
        await go('opened')
        return
      }
      // Another browser or address must enter the code by hand.
      if (result.error === 'passkey_unsupported') unsentCode.value = setupCode.value
      passkeyError.value = window.prksSetupMessage?.(result) || t('setup.error.failed')
      return
    }
    password.value = ''
    setupCode.value = ''
    unsentCode.value = ''
    if (!result.recoveryCodes?.length) {
      leave()
      return
    }
    recoveryCodes.value = result.recoveryCodes
    recoveryLogin.value = result.login
    await go('codes')
  } finally {
    busy.value = false
  }
}

function leave(): void {
  password.value = ''
  setupCode.value = ''
  recoveryCodes.value = []
  props.openApplication()
}

onMounted(load)

defineExpose({ step })
</script>

<template>
  <section class="prks-setup__panel" aria-labelledby="prks-setup-heading">
    <p class="prks-setup__brand">PRKS</p>

    <PrksState v-if="step === 'loading'" kind="loading" :message="t('setup.checking')" />

    <template v-else-if="step === 'unreachable'">
      <h1 id="prks-setup-heading" ref="heading" class="prks-setup__title" tabindex="-1">{{ t('setup.unreachableTitle') }}</h1>
      <PrksInlineMessage tone="error" status>
        {{ t('setup.unreachableBody') }}
      </PrksInlineMessage>
      <div class="prks-form-actions">
        <PrksButton variant="primary" @click="load">{{ t('setup.tryAgain') }}</PrksButton>
      </div>
    </template>

    <template v-else-if="step === 'restart'">
      <h1 id="prks-setup-heading" ref="heading" class="prks-setup__title" tabindex="-1">{{ t('setup.restartTitle') }}</h1>
      <I18nText v-if="chosenFolder" tag="p" class="prks-setup__lead" keypath="setup.restartFolder">
        <template #folder><code id="prks-setup-chosen-folder">{{ chosenFolder }}</code></template>
      </I18nText>
      <p v-else class="prks-setup__lead">{{ t('setup.restartChosen') }}</p>
      <p class="prks-setup__note">
        {{ t('setup.restartNote') }}
      </p>
      <div class="prks-form-actions">
        <PrksButton variant="primary" @click="load">{{ t('setup.reload') }}</PrksButton>
      </div>
    </template>

    <template v-else-if="step === 'opening' || step === 'opened' || step === 'stuck'">
      <h1 id="prks-setup-heading" ref="heading" class="prks-setup__title" tabindex="-1">
        {{ step === 'stuck' ? t('setup.stuckTitle') : t('setup.openedTitle') }}
      </h1>
      <PrksInlineMessage v-if="passkeyError" tone="warning" status>{{ passkeyError }}</PrksInlineMessage>
      <PrksInlineMessage v-if="unsentCode" tone="warning" status>
        {{ t('setup.codeNotHandedOff') }}
        <code class="prks-mono" data-testid="setup-code">{{ unsentCode }}</code>
      </PrksInlineMessage>
      <PrksInlineMessage v-if="codeProblem" tone="warning" status :data-testid="codeProblem.id">
        {{ codeProblem.text }}
        <code class="prks-mono" data-testid="setup-reset-command">{{ resetCommand }}</code>
        {{ t('setup.resetCommandTesting') }}
        <code class="prks-mono" data-testid="setup-reset-command-testing">{{ testingResetCommand }}</code>
        <template v-if="lostLogins.length > 1">
          {{ t('setup.ownerLoginUnknown', { ownerLogin: OWNER_LOGIN, logins: lostLogins.map(shellArgument).join(', ') }) }}
        </template>
        <template v-else-if="lostLogins.length === 1">
          {{ t('setup.ownerLoginUnconfirmed', { login: resetLogin }) }}
        </template>
      </PrksInlineMessage>
      <PrksState
        v-if="step === 'opening'"
        kind="loading"
        :message="setupCode ? t('setup.starting') : t('setup.opening')"
      />
      <template v-else>
        <PrksInlineMessage v-if="step === 'stuck'" tone="warning" status>
          {{ t('setup.stuckBody') }}
        </PrksInlineMessage>
        <div class="prks-form-actions">
          <PrksButton variant="primary" @click="openApplication">{{ t('setup.open') }}</PrksButton>
        </div>
      </template>
    </template>

    <template v-else>
      <p class="prks-setup__step">{{ t('setup.step', { step: stepIndex + 1, total: STEPS.length }) }}</p>
      <ol class="prks-setup__steps" :aria-label="t('setup.steps.label')">
        <li
          v-for="(name, index) in stepNames"
          :key="name"
          class="prks-setup__steps-item"
          :aria-current="index === stepIndex ? 'step' : undefined"
        >{{ name }}</li>
      </ol>

      <form v-if="step === 'token'" class="prks-stack" novalidate @submit.prevent="tokenNext">
        <h1 id="prks-setup-heading" ref="heading" class="prks-setup__title" tabindex="-1">{{ t('setup.title') }}</h1>
        <p class="prks-setup__lead">
          {{ t('setup.lead') }}
        </p>
        <PrksInlineMessage v-if="resumed">
          {{ t('setup.resumed') }}
        </PrksInlineMessage>
        <PrksField
          :label="t('setup.token')"
          for-id="prks-setup-token"
          :error="tokenError"
          :help="t('setup.tokenHelp', { dataRoot: DATA_ROOT })"
        >
          <template #default="{ labelledBy, describedBy }">
            <input
              id="prks-setup-token"
              v-model="token"
              :aria-labelledby="labelledBy"
              :aria-describedby="describedBy"
              class="prks-input"
              type="password"
              name="token"
              autocomplete="one-time-code"
              spellcheck="false"
              autocapitalize="none"
              required
              aria-required="true"
              :aria-invalid="tokenError ? 'true' : 'false'"
            />
          </template>
        </PrksField>
        <pre class="prks-setup__command"><code>{{ TOKEN_COMMAND }}</code></pre>
        <div class="prks-form-actions">
          <PrksButton variant="primary" type="submit">{{ t('setup.continue') }}</PrksButton>
        </div>
        <details v-if="storage === 'choosable'" id="prks-setup-folder" class="work-upload-meta__details prks-setup__folder">
          <summary class="work-upload-meta__summary">
            <span class="work-upload-meta__summary-chevron" aria-hidden="true"></span>
            <span class="work-upload-meta__summary-text">
              <span class="work-upload-meta__summary-title-row">
                <span class="work-upload-meta__summary-title">{{ t('setup.folderSummary') }}</span>
                <span class="work-upload-meta__summary-optional">{{ t('setup.optional') }}</span>
              </span>
            </span>
          </summary>
          <div class="work-upload-meta__details-body prks-setup__folder-body">
            <p class="prks-setup__note">
              {{ t('setup.folderNote') }}
            </p>
            <PrksField :label="t('setup.folder')" for-id="prks-setup-folder-path" :error="folderError">
              <template #default="{ labelledBy, describedBy }">
                <input
                  id="prks-setup-folder-path"
                  v-model="folder"
                  :aria-labelledby="labelledBy"
                  :aria-describedby="describedBy"
                  class="prks-input"
                  type="text"
                  name="folder"
                  autocomplete="off"
                  spellcheck="false"
                  autocapitalize="none"
                  :aria-invalid="folderError ? 'true' : 'false'"
                />
              </template>
            </PrksField>
            <div class="prks-form-actions">
              <PrksButton :busy="choosing" :busy-label="t('setup.checkingFolder')" @click="useFolder">{{ t('setup.useFolder') }}</PrksButton>
            </div>
          </div>
        </details>
      </form>

      <form v-else-if="step === 'account'" class="prks-stack" novalidate @submit.prevent="accountNext">
        <h1 id="prks-setup-heading" ref="heading" class="prks-setup__title" tabindex="-1">{{ t('setup.accountTitle') }}</h1>
        <p class="prks-setup__lead">
          {{ t('setup.accountLead') }}
        </p>
        <PrksField :label="t('setup.login')" for-id="prks-setup-login" :error="loginError">
          <template #default="{ labelledBy, describedBy }">
            <input
              id="prks-setup-login"
              v-model="login"
              :aria-labelledby="labelledBy"
              :aria-describedby="describedBy"
              class="prks-input"
              type="text"
              name="username"
              autocomplete="username"
              spellcheck="false"
              autocapitalize="none"
              required
              aria-required="true"
              :aria-invalid="loginError ? 'true' : 'false'"
            />
          </template>
        </PrksField>
        <PrksField
          :label="t('setup.displayName')"
          for-id="prks-setup-display-name"
          :error="displayNameError"
          :help="t('setup.displayNameHelp')"
        >
          <template #default="{ labelledBy, describedBy }">
            <input
              id="prks-setup-display-name"
              v-model="displayName"
              :aria-labelledby="labelledBy"
              :aria-describedby="describedBy"
              class="prks-input"
              type="text"
              name="name"
              autocomplete="name"
              :aria-invalid="displayNameError ? 'true' : 'false'"
            />
          </template>
        </PrksField>
        <PrksField
          :label="t('setup.password')"
          for-id="prks-setup-password"
          :help="t('account.password.help')"
          :error="passwordError"
        >
          <template #default="{ labelledBy, describedBy }">
            <input
              id="prks-setup-password"
              v-model="password"
              :aria-labelledby="labelledBy"
              :aria-describedby="describedBy"
              class="prks-input"
              type="password"
              name="new-password"
              autocomplete="new-password"
              required
              aria-required="true"
              :aria-invalid="passwordError ? 'true' : 'false'"
            />
          </template>
        </PrksField>
        <PrksField :label="t('setup.passwordAgain')" for-id="prks-setup-password-again" :error="passwordAgainError">
          <template #default="{ labelledBy, describedBy }">
            <input
              id="prks-setup-password-again"
              v-model="passwordAgain"
              :aria-labelledby="labelledBy"
              :aria-describedby="describedBy"
              class="prks-input"
              type="password"
              name="new-password-again"
              autocomplete="new-password"
              required
              aria-required="true"
              :aria-invalid="passwordAgainError ? 'true' : 'false'"
            />
          </template>
        </PrksField>
        <PrksField
          :label="t('setup.libraryName')"
          for-id="prks-setup-library"
          :error="libraryError"
          :help="t('setup.libraryNameHelp')"
        >
          <template #default="{ labelledBy, describedBy }">
            <input
              id="prks-setup-library"
              v-model="libraryName"
              :aria-labelledby="labelledBy"
              :aria-describedby="describedBy"
              class="prks-input"
              type="text"
              name="library"
              autocomplete="off"
              :aria-invalid="libraryError ? 'true' : 'false'"
            />
          </template>
        </PrksField>
        <div class="prks-form-actions">
          <PrksButton variant="secondary" @click="go('token')">{{ t('common.action.back') }}</PrksButton>
          <PrksButton variant="primary" type="submit">{{ t('setup.continue') }}</PrksButton>
        </div>
      </form>

      <form v-else-if="step === 'passkey'" class="prks-stack" novalidate @submit.prevent="createPasskey">
        <h1 id="prks-setup-heading" ref="heading" class="prks-setup__title" tabindex="-1">{{ t('setup.passkeyTitle') }}</h1>
        <p class="prks-setup__lead">{{ t('setup.passkeyLead') }}</p>
        <p class="prks-setup__note">{{ t('setup.passkeyNext') }}</p>
        <PrksInlineMessage v-if="passkeyError" tone="error" status>{{ passkeyError }}</PrksInlineMessage>
        <PrksInlineMessage v-if="unsentCode" tone="warning" status>
          {{ t('setup.codeNotHandedOff') }}
          <code class="prks-mono" data-testid="setup-code">{{ unsentCode }}</code>
        </PrksInlineMessage>
        <div class="prks-form-actions">
          <PrksButton id="prks-setup-create-passkey" variant="primary" type="submit" :busy="busy" :busy-label="t('setup.passkeyCreating')">{{ t('setup.passkeyCreate') }}</PrksButton>
        </div>
      </form>

      <div v-else-if="step === 'codes'" class="prks-stack">
        <h1 id="prks-setup-heading" ref="heading" class="prks-setup__title" tabindex="-1">{{ t('signIn.recoveryCodesTitle') }}</h1>
        <p class="prks-setup__lead">{{ t('signIn.recoveryCodesHint') }}</p>
        <RecoveryCodes :codes="recoveryCodes" :login="recoveryLogin" list-id="prks-setup-recovery-code-list" id-prefix="prks-setup-recovery-codes" />
        <p class="prks-setup__note">{{ t('setup.codesNext') }}</p>
        <div class="prks-form-actions">
          <PrksButton id="prks-setup-recovery-codes-done" variant="primary" @click="leave">{{ t('signIn.recoveryCodesDone') }}</PrksButton>
        </div>
      </div>

      <form v-else class="prks-stack" novalidate @submit.prevent="finish">
        <h1 id="prks-setup-heading" ref="heading" class="prks-setup__title" tabindex="-1">{{ t('setup.reviewTitle') }}</h1>
        <dl class="prks-setup__review">
          <dt>{{ t('setup.login') }}</dt>
          <dd>{{ login.trim() }}</dd>
          <dt>{{ t('setup.displayName') }}</dt>
          <dd>{{ shownDisplayName }}</dd>
          <dt>{{ t('setup.library') }}</dt>
          <dd>{{ shownLibraryName }}</dd>
        </dl>
        <p class="prks-setup__note">
          {{ t('setup.reviewNote') }}
        </p>
        <p class="prks-setup__note">
          {{ t('setup.backupNote') }}
        </p>
        <PrksInlineMessage v-if="finishError" tone="error" status>{{ finishError }}</PrksInlineMessage>
        <div class="prks-form-actions">
          <PrksButton variant="secondary" :disabled="busy" @click="go('account')">{{ t('common.action.back') }}</PrksButton>
          <PrksButton variant="primary" type="submit" :busy="busy" :busy-label="t('setup.settingUp')">{{ t('setup.finish') }}</PrksButton>
        </div>
      </form>
    </template>
  </section>
  <div v-if="!codeProblem && !['unreachable', 'stuck', 'restart'].includes(step)" class="prks-front-page__picture"><ReadingRoom /></div>
</template>
