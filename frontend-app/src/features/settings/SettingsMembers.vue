<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { useQuery, useQueryClient } from '@tanstack/vue-query'
import { formatters, t } from '../../i18n'
import {
  MEMBER_ROLES,
  createMember,
  endMemberSessions,
  endMemberSessionsError,
  issueMemberCode,
  listMemberSessions,
  listMembers,
  memberErrorMessage,
  memberListRefused,
  removeMember,
  setMemberDisabled,
  setMemberRole,
  type IssuedCode,
  type Member,
  type MemberRole,
} from '../../api/members'
import { getAuthMode } from '../../api/account'
import { stepUpFailure, withStepUp } from '../../api/passkeys'
import { PrksApiError } from '../../api/http'
import { newRequestId } from '../../api/request-id'
import PrksButton from '../../components/PrksButton.vue'
import PrksChoiceGroup from '../../components/PrksChoiceGroup.vue'
import PrksField from '../../components/PrksField.vue'
import PrksInlineMessage from '../../components/PrksInlineMessage.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import SettingsSessionDevice from './SettingsSessionDevice.vue'
import { deviceTitle } from './sessionDeviceText'
import { prksQueryKeys } from '../../query/keys'
import { useCopyFeedback } from '../copy-feedback'
import { setSettingsCloseGuard, settingsActiveCategory, settingsOpenCount } from './navigation'
import { onSettingsClosed } from './onSettingsClosed'
import { retryWithFocus } from './retryFocus'

/**
 * Library members (#1791), owner only: add an account, change a role,
 * remove a member, disable or re-enable an account, issue a one-time code
 * for a first or forgotten password, and sign out a member's sessions.
 * The server keeps every rule; a refusal shows its message. A code stays
 * beside its member until Hide code or until Settings closes, and only in
 * the memory of this page. The owner's password lives only in its field and is cleared after each answer.
 */
const queryClient = useQueryClient()
const list = useQuery({
  queryKey: prksQueryKeys.members.list(),
  enabled: computed(() => settingsActiveCategory.value === 'members'),
  staleTime: 0,
  refetchOnWindowFocus: false,
  retry: false,
  queryFn: ({ signal }) => listMembers(signal),
})

// Settings keeps this panel mounted, so read again when the category or the modal reopens.
function readBefore(): boolean {
  return list.data.value !== undefined || list.isError.value
}
watch(settingsActiveCategory, (now, before) => {
  if (now === 'members' && before !== 'members' && readBefore()) void list.refetch()
  if (now === 'members' && before !== 'members' && mode.isError.value) void mode.refetch()
})
// A code that is answered after Settings closed is not shown, also when Settings is open again.
let opening = 0
watch(settingsOpenCount, () => {
  opening += 1
  confirming.value = null
  codes.clear()
  if (settingsActiveCategory.value === 'members' && readBefore()) void list.refetch()
})

const members = computed<Member[]>(() => list.data.value ?? [])
const loadError = computed(() => (list.error.value ? memberErrorMessage(list.error.value) : ''))
// A permission refusal does not change on another try.
const refused = computed(() => memberListRefused(list.error.value))

const busy = ref<string | null>(null)
const formError = ref('')
const status = ref('')
type PanelAction = 'remove' | 'disable' | 'role'
const confirming = ref<{ userId: string; action: PanelAction } | null>(null)
const draftRole = ref<MemberRole>('reader')

function named(action: string, member: Member): string {
  return t('settings.members.namedAction', { action, name: nameOf(member) })
}

function openPanel(member: Member, action: PanelAction): void {
  if (busy.value) return
  draftRole.value = member.role
  confirming.value = { userId: member.userId, action }
  void nextTick(() => {
    const panel = document.getElementById(`prks-member-panel-${member.userId}`)
    panel?.querySelector<HTMLElement>('input:checked, [data-prks-member-action="cancel"]')?.focus()
  })
}

function cancelPanel(): void {
  const panel = confirming.value
  if (busy.value || !panel) return
  confirming.value = null
  void nextTick(() => document.getElementById(`prks-member-${panel.action}-${panel.userId}`)?.focus())
}
interface ShownCode { name: string; login: string; issued: IssuedCode; copied: boolean }
const codes = reactive(new Map<string, ShownCode>())
const copying = useCopyFeedback()

function showCode(member: Member, issued: IssuedCode): void {
  codes.set(member.userId, { name: nameOf(member), login: member.login, issued, copied: false })
}

async function copyCode(userId: string, shown: ShownCode, withSteps: boolean): Promise<void> {
  const text = withSteps
    ? t('settings.members.codeInstructions', {
      address: `${window.location.origin}/`, login: shown.login, code: shown.issued.code,
      time: when(shown.issued.expiresAt), action: t('signIn.useCode'),
    })
    : shown.issued.code
  if (await copying.copyText(`${withSteps ? 'steps' : 'code'}:${userId}`, text)) shown.copied = true
}

function copyLabel(id: string, label: string): string {
  const result = copying.result.value
  return result?.id !== id ? label : t(result.ok ? 'common.status.copied' : 'common.status.copyFailed')
}

setSettingsCloseGuard((close) => {
  const lost = [...codes.values()].filter((shown) => !shown.copied)
  if (!lost.length || !window.prksConfirmDialog) return false
  void window.prksConfirmDialog({
    title: t('settings.members.closeCodesTitle'),
    message: t('settings.members.closeCodes', { count: lost.length, names: lost.map((shown) => shown.name).join(', ') }),
    confirmLabel: t('settings.members.closeAnyway'),
    cancelLabel: t('settings.members.keepCodes'),
    danger: true,
  }).then((yes) => { if (yes) close() })
  return true
})
onBeforeUnmount(() => setSettingsCloseGuard(null))

function nameOf(member: Member): string {
  return member.displayName && member.displayName !== member.login
    ? `${member.displayName} (${member.login})`
    : member.login
}

function when(value: string | null): string {
  return value ? formatters().dateTime(value) || value : ''
}

const ROLE_LABELS = {
  owner: 'settings.members.role.owner',
  editor: 'settings.members.role.editor',
  reader: 'settings.members.role.reader',
} as const

function roleLabel(role: MemberRole): string {
  return t(ROLE_LABELS[role])
}

async function act(key: string, run: () => Promise<string | void>): Promise<void> {
  if (busy.value) return
  const panel = confirming.value
  const panelId = panel && `prks-member-panel-${panel.userId}`
  const restore = panelId && document.getElementById(panelId)?.contains(document.activeElement)
  const at = opening
  busy.value = key
  formError.value = ''
  status.value = ''
  try {
    const done = await withStepUp(run)
    if (done) status.value = done
  } catch (error) {
    formError.value = stepUpFailure(error) ?? memberErrorMessage(error)
  } finally {
    confirming.value = null
    busy.value = null
    void queryClient.invalidateQueries({ queryKey: prksQueryKeys.account.libraryRole() })
    await queryClient.invalidateQueries({ queryKey: prksQueryKeys.members.all() })
    await nextTick()
    if (panel && restore && at === opening && document.activeElement === document.body) {
      const previous = document.getElementById(`prks-member-${panel.action}-${panel.userId}`)
      const role = document.getElementById(`prks-member-role-${panel.userId}`)
      const fallback = document.querySelector<HTMLElement>('#prks-members .prks-members__role, [data-prks-members-retry]')
      const target = previous ?? role ?? fallback
      target?.focus()
    }
  }
}

// --- add an account ---
const newLogin = ref('')
const newName = ref('')
const newRole = ref<MemberRole>('editor')
const loginError = ref('')
let createKey: string | null = null

async function create(): Promise<void> {
  loginError.value = ''
  if (!newLogin.value.trim()) {
    loginError.value = t('settings.members.enterLogin')
    return
  }
  // One key per filled form, so a retry after a lost answer cannot add a second account.
  createKey ??= newRequestId()
  const key = createKey
  const at = opening
  await act('create', async () => {
    const { member, code } = await createMember(newLogin.value.trim(), newName.value.trim(), newRole.value, key)
    createKey = null
    newLogin.value = ''
    newName.value = ''
    newRole.value = 'editor'
    if (!code || at !== opening) return t('settings.members.createdNoCode', { name: nameOf(member) })
    showCode(member, code)
  })
}
watch([newLogin, newName, newRole], () => { createKey = null })

// --- one member ---
function changeRole(member: Member): void {
  const role = draftRole.value
  if (role === member.role || confirming.value?.action !== 'role' || confirming.value.userId !== member.userId) return
  void act(`role:${member.userId}`, async () => {
    await setMemberRole(member.userId, role)
    return t('settings.members.roleChanged', { name: nameOf(member), role: roleLabel(role) })
  })
}

function issueCode(member: Member): void {
  const at = opening
  // One key for the step-up retry too: the server answers a repeat without issuing a second code.
  const key = newRequestId()
  void act(`code:${member.userId}`, async () => {
    let issued: IssuedCode | null
    try {
      issued = await issueMemberCode(member.userId, key)
    } catch (error) {
      // Without a refusal, the server may have replaced the code on show.
      const refusal = error instanceof PrksApiError && error.status >= 400 && error.status < 500
      if (!refusal) codes.delete(member.userId)
      throw error
    }
    if (!issued || at !== opening) {
      // The answer that was lost may have replaced the code on show.
      codes.delete(member.userId)
      return t('settings.members.codeNotShown', { name: nameOf(member) })
    }
    showCode(member, issued)
  })
}

function confirmed(member: Member): void {
  const pending = confirming.value
  if (!pending || pending.action === 'role' || pending.userId !== member.userId) return
  if (pending.action === 'remove') {
    void act(`remove:${member.userId}`, async () => {
      await removeMember(member.userId)
      codes.delete(member.userId)
      return t('settings.members.removed', { name: nameOf(member) })
    })
  } else {
    void act(`disable:${member.userId}`, async () => {
      await setMemberDisabled(member.userId, true)
      codes.delete(member.userId)
      return t('settings.members.disabledDone', { name: nameOf(member) })
    })
  }
}

function enable(member: Member): void {
  void act(`enable:${member.userId}`, async () => {
    await setMemberDisabled(member.userId, false)
    return t('settings.members.enabledDone', { name: nameOf(member) })
  })
}

// --- a member's sessions ---
const sessionsOf = ref<Member | null>(null)
const sessions = useQuery({
  queryKey: computed(() => prksQueryKeys.members.sessions(sessionsOf.value?.userId ?? '')),
  enabled: computed(() => sessionsOf.value !== null && settingsActiveCategory.value === 'members'),
  staleTime: 0,
  refetchOnWindowFocus: false,
  retry: false,
  queryFn: ({ signal }) => listMemberSessions(sessionsOf.value?.userId ?? '', signal),
})
// A loopback owner has no sessions: the server serves no member-session route then.
const mode = useQuery({
  queryKey: prksQueryKeys.account.authMode(),
  enabled: computed(() => settingsActiveCategory.value === 'members'),
  staleTime: Number.POSITIVE_INFINITY,
  refetchOnWindowFocus: false,
  retry: false,
  queryFn: ({ signal }) => getAuthMode(signal),
})
const ownerPassword = ref('')
const passwordError = ref('')
// The open panel keeps its query key and enabled flag across a reopen, so nothing else reads again.
// A password typed before Settings closed must not sign anyone out after it reopens.
watch(settingsOpenCount, () => {
  ownerPassword.value = ''
  passwordError.value = ''
  if (settingsActiveCategory.value === 'members' && mode.isError.value) void mode.refetch()
  if (settingsActiveCategory.value === 'members' && sessionsOf.value !== null) void sessions.refetch()
})
onSettingsClosed(() => {
  opening += 1
  codes.clear()
  ownerPassword.value = ''
  passwordError.value = ''
})
const sessionsError = ref('')
const sessionsStatus = ref('')
const ending = ref<string | null>(null)

function toggleSessions(member: Member): void {
  confirming.value = null
  sessionsOf.value = sessionsOf.value?.userId === member.userId ? null : member
  ownerPassword.value = ''
  passwordError.value = ''
  sessionsError.value = ''
  sessionsStatus.value = ''
}

function showEndRefusal(answer: ReturnType<typeof endMemberSessionsError>): void {
  if (answer.memberGone) {
    // The refreshed list drops the row, so the message goes below the list.
    sessionsOf.value = null
    formError.value = answer.message
  } else if (answer.field === 'current') passwordError.value = answer.message
  else sessionsError.value = answer.message
}

async function end(target: string | 'all'): Promise<void> {
  const member = sessionsOf.value
  if (!member || ending.value) return
  passwordError.value = ''
  sessionsError.value = ''
  sessionsStatus.value = ''
  if (!ownerPassword.value) {
    passwordError.value = t('settings.account.enterCurrent')
    return
  }
  ending.value = target
  // A Settings reopening forgets the password and messages; a late answer must not touch the new ones.
  const at = opening
  try {
    const ended = await endMemberSessions(member.userId, ownerPassword.value, target)
    if (at === opening) sessionsStatus.value = t('settings.members.sessionsEnded', { count: ended })
  } catch (error) {
    if (at === opening) showEndRefusal(endMemberSessionsError(error))
  } finally {
    if (at === opening) ownerPassword.value = ''
    ending.value = null
    await queryClient.invalidateQueries({ queryKey: prksQueryKeys.members.all() })
  }
}
</script>

<template>
  <h4 class="prks-settings-panel__title">{{ t('settings.members.title') }}</h4>
  <section class="prks-settings-section" aria-labelledby="prks-settings-members-heading">
    <PrksSectionHeader id="prks-settings-members-heading">
      {{ t('settings.members.heading') }} <span class="prks-settings-scope">{{ t('settings.scope.libraryWide') }}</span>
    </PrksSectionHeader>
    <p class="prks-settings-hint">{{ t('settings.members.hint') }}</p>
    <template v-if="loadError">
      <PrksInlineMessage tone="error" status>{{ loadError }}</PrksInlineMessage>
      <PrksButton v-if="!refused" variant="secondary" data-prks-members-retry @click="retryWithFocus($event, list.refetch)">{{ t('settings.account.retry') }}</PrksButton>
    </template>
    <p v-else-if="list.isPending.value" class="prks-settings-hint" aria-live="polite">{{ t('settings.members.loading') }}</p>
    <template v-else-if="mode.isError.value">
      <PrksInlineMessage tone="error" status>{{ t('settings.members.modeFailed') }}</PrksInlineMessage>
      <PrksButton variant="secondary" data-prks-members-mode-retry @click="retryWithFocus($event, mode.refetch)">{{ t('settings.account.retry') }}</PrksButton>
    </template>
    <ul v-if="!loadError && !list.isPending.value" id="prks-members" class="prks-members">
      <li
        v-for="member in members"
        :key="member.userId"
        class="prks-members__row"
        :data-prks-member="member.login"
      >
        <div class="prks-members__facts">
          <strong>{{ nameOf(member) }}</strong>
          <span v-if="member.you" class="prks-settings-scope">{{ t('settings.members.you') }}</span>
          <span v-if="member.disabled" class="prks-settings-scope">{{ t('settings.members.disabled') }}</span>
          <span v-if="member.setupPending" class="prks-members__note">
            {{ member.setupCodeExpiresAt
              ? t('settings.members.pendingUntil', { time: when(member.setupCodeExpiresAt) })
              : t('settings.members.pending') }}
          </span>
          <span v-else-if="member.setupCodeExpiresAt" class="prks-members__note">
            {{ t('settings.members.resetUntil', { time: when(member.setupCodeExpiresAt) }) }}
          </span>
        </div>
        <div class="prks-members__actions">
          <PrksButton
            :id="`prks-member-role-${member.userId}`"
            class="prks-members__role"
            icon="pencil"
            data-prks-member-action="role"
            :aria-label="named(roleLabel(member.role), member)"
            :aria-expanded="confirming?.userId === member.userId && confirming.action === 'role'"
            :disabled="busy !== null"
            @click="openPanel(member, 'role')"
          >
            {{ roleLabel(member.role) }}
          </PrksButton>
          <PrksButton
            v-if="!member.you && !member.disabled"
            variant="secondary"
            icon="key-round"
            :aria-label="named(member.setupPending ? t('settings.members.newSetupCode') : t('settings.members.resetPassword'), member)"
            data-prks-member-action="code"
            :busy="busy === `code:${member.userId}`"
            :disabled="busy !== null"
            @click="issueCode(member)"
          >{{ member.setupPending ? t('settings.members.newSetupCode') : t('settings.members.resetPassword') }}</PrksButton>
          <PrksButton
            v-if="!member.you && mode.data.value === 'session'"
            variant="secondary"
            icon="monitor"
            :aria-label="named(t('settings.members.sessions'), member)"
            data-prks-member-action="sessions"
            :aria-expanded="sessionsOf?.userId === member.userId ? 'true' : 'false'"
            :disabled="ending !== null || busy !== null"
            @click="toggleSessions(member)"
          >{{ t('settings.members.sessions') }}</PrksButton>
          <PrksButton
            v-if="member.disabled"
            variant="secondary"
            icon="user-check"
            :aria-label="named(t('settings.members.enable'), member)"
            data-prks-member-action="enable"
            :busy="busy === `enable:${member.userId}`"
            :disabled="busy !== null"
            @click="enable(member)"
          >{{ t('settings.members.enable') }}</PrksButton>
          <PrksButton
            v-else-if="!member.you"
            variant="quiet-danger"
            :id="`prks-member-disable-${member.userId}`"
            icon="ban"
            :aria-label="named(t('settings.members.disable'), member)"
            data-prks-member-action="disable"
            :disabled="busy !== null"
            @click="openPanel(member, 'disable')"
          >{{ t('settings.members.disable') }}</PrksButton>
          <PrksButton
            v-if="!member.you"
            variant="quiet-danger"
            :id="`prks-member-remove-${member.userId}`"
            icon="trash"
            :compact-label="t('settings.members.remove')"
            :aria-label="named(t('settings.members.remove'), member)"
            data-prks-member-action="remove"
            :disabled="busy !== null"
            @click="openPanel(member, 'remove')"
          />
        </div>
        <div v-if="confirming?.userId === member.userId" :id="`prks-member-panel-${member.userId}`"
          class="prks-members__confirm" role="group" data-prks-escape-scope :aria-label="named(t('settings.members.confirmLabel'), member)">
          <PrksChoiceGroup
            v-if="confirming.action === 'role'"
            :id="`prks-role-choices-${member.userId}`"
            v-model="draftRole"
            :label="t('settings.members.roleFor', { name: nameOf(member) })"
            :choices="MEMBER_ROLES"
            :label-for="roleLabel"
            :disabled="busy !== null"
          />
          <p v-else>
            {{ confirming.action === 'remove'
              ? t('settings.members.confirmRemove', { name: nameOf(member) })
              : t('settings.members.confirmDisable', { name: nameOf(member) }) }}
          </p>
          <div class="prks-form-actions">
            <PrksButton
              v-if="confirming.action === 'role'"
              variant="primary"
              data-prks-member-action="apply-role"
              :disabled="draftRole === member.role || busy !== null"
              :busy="busy === `role:${member.userId}`"
              :busy-label="t('common.status.saving')"
              @click="changeRole(member)"
            >{{ t('settings.members.applyRole') }}</PrksButton>
            <PrksButton
              v-else
              variant="danger"
              data-prks-member-action="confirm"
              :busy="busy === `${confirming.action}:${member.userId}`"
              :busy-label="t('settings.members.working')"
              @click="confirmed(member)"
            >
              {{ confirming.action === 'remove' ? t('settings.members.remove') : t('settings.members.disable') }}
            </PrksButton>
            <PrksButton variant="secondary" data-prks-member-action="cancel" data-prks-escape-cancel :disabled="busy !== null" @click="cancelPanel">
              {{ t('settings.members.cancel') }}
            </PrksButton>
          </div>
        </div>
        <div
          v-for="shown in [codes.get(member.userId)].filter((code) => code !== undefined)"
          :key="shown.issued.code"
          class="prks-members__code"
          role="group"
          :aria-label="named(t('settings.members.codeLabel'), member)"
        >
          <p>{{ t('settings.members.codeHint', { name: shown.name, time: when(shown.issued.expiresAt), action: t('signIn.useCode') }) }}</p>
          <code class="prks-members__code-value" data-prks-member-code translate="no">{{ shown.issued.code }}</code>
          <div class="prks-form-actions">
            <PrksButton icon="copy" data-prks-member-action="copy-code" @click="copyCode(member.userId, shown, false)">
              {{ copyLabel(`code:${member.userId}`, t('settings.members.copyCode')) }}
            </PrksButton>
            <PrksButton icon="clipboard-list" data-prks-member-action="copy-steps" @click="copyCode(member.userId, shown, true)">
              {{ copyLabel(`steps:${member.userId}`, t('settings.members.copySteps')) }}
            </PrksButton>
            <PrksButton variant="ghost" data-prks-member-action="hide-code" @click="codes.delete(member.userId)">{{ t('settings.members.hideCode') }}</PrksButton>
          </div>
        </div>
        <div v-if="sessionsOf?.userId === member.userId" class="prks-members__sessions">
          <template v-if="sessions.isError.value">
            <PrksInlineMessage tone="error" status>{{ t('settings.members.sessionsFailed') }}</PrksInlineMessage>
            <PrksButton icon="rotate-ccw" data-prks-member-action="retry" @click="retryWithFocus($event, sessions.refetch)">
              {{ t('settings.account.retry') }}
            </PrksButton>
          </template>
          <p v-else-if="sessions.isPending.value" class="prks-settings-hint" aria-live="polite">
            {{ t('settings.account.sessionsLoading') }}
          </p>
          <template v-else>
            <p v-if="(sessions.data.value ?? []).length === 0" class="prks-settings-hint">
              {{ t('settings.members.noSessions') }}
            </p>
            <ul v-else class="prks-account-sessions">
              <li v-for="row in sessions.data.value" :key="row.id" class="prks-account-sessions__row">
                <div class="prks-account-sessions__facts">
                  <SettingsSessionDevice :device="row" />
                  <span class="prks-account-sessions__note">{{ t('settings.account.signedInAt', { time: when(row.createdAt) }) }}</span>
                  <span class="prks-account-sessions__note">{{ t('settings.account.lastUsedAt', { time: when(row.lastUsedAt) }) }}</span>
                </div>
                <PrksButton
                  variant="secondary"
                  :aria-label="t('settings.account.endOneLabel', { device: deviceTitle(row), time: when(row.createdAt) })"
                  :busy="ending === row.id"
                  :busy-label="t('settings.account.ending')"
                  :disabled="ending !== null"
                  @click="end(row.id)"
                >
                  {{ t('settings.account.endOne') }}
                </PrksButton>
              </li>
            </ul>
            <form v-if="(sessions.data.value ?? []).length > 0" novalidate @submit.prevent="end('all')">
              <PrksField :label="t('settings.account.sessionsPassword')" for-id="prks-member-sessions-current" :error="passwordError">
                <template #default="{ labelledBy, describedBy }">
                  <input
                    id="prks-member-sessions-current"
                    v-model="ownerPassword"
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
                  type="submit"
                  variant="secondary"
                  :busy="ending === 'all'"
                  :busy-label="t('settings.account.ending')"
                  :disabled="ending !== null"
                >
                  {{ t('settings.members.endAll', { name: nameOf(member) }) }}
                </PrksButton>
              </div>
            </form>
          </template>
          <PrksInlineMessage v-if="sessionsError" tone="error" status>{{ sessionsError }}</PrksInlineMessage>
          <PrksInlineMessage v-if="sessionsStatus" status>{{ sessionsStatus }}</PrksInlineMessage>
        </div>
      </li>
    </ul>
    <p class="prks-sr-only" role="status">{{ copying.message.value }}</p>
    <PrksInlineMessage v-if="formError" tone="error" status>{{ formError }}</PrksInlineMessage>
    <PrksInlineMessage v-if="status" status>{{ status }}</PrksInlineMessage>
  </section>
  <section v-if="!loadError && !list.isPending.value" class="prks-settings-section" aria-labelledby="prks-settings-members-add-heading">
    <PrksSectionHeader id="prks-settings-members-add-heading">{{ t('settings.members.addHeading') }}</PrksSectionHeader>
    <p class="prks-settings-hint">{{ t('settings.members.addHint') }}</p>
    <form id="prks-members-add" novalidate @submit.prevent="create">
      <PrksField :label="t('settings.members.login')" for-id="prks-member-login" :error="loginError">
        <template #default="{ labelledBy, describedBy }">
          <input id="prks-member-login" v-model="newLogin" class="prks-input" type="text" autocomplete="off"
            autocapitalize="none" spellcheck="false" :aria-labelledby="labelledBy" :aria-describedby="describedBy"
            :aria-invalid="loginError ? 'true' : 'false'" :disabled="busy === 'create'" />
        </template>
      </PrksField>
      <PrksField :label="t('settings.members.displayName')" for-id="prks-member-name">
        <template #default="{ labelledBy, describedBy }">
          <input id="prks-member-name" v-model="newName" class="prks-input" type="text" autocomplete="off"
            :aria-labelledby="labelledBy" :aria-describedby="describedBy" :disabled="busy === 'create'" />
        </template>
      </PrksField>
      <PrksChoiceGroup
        id="prks-member-new-role"
        v-model="newRole"
        :label="t('settings.members.roleLabel')"
        :choices="MEMBER_ROLES"
        :label-for="roleLabel"
        :disabled="busy === 'create'"
      />
      <div class="prks-form-actions">
        <PrksButton id="prks-members-create" type="submit" variant="primary" :busy="busy === 'create'"
          :busy-label="t('settings.members.working')" :disabled="busy !== null">
          {{ t('settings.members.add') }}
        </PrksButton>
      </div>
    </form>
  </section>
</template>
