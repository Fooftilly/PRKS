<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuTrigger,
} from 'reka-ui'
import { canSignOut, deviceTrust, getAccountName, onSignInModeLearned, signOutThisBrowser } from '../api/account'
import { openSettingsTo, openSettingsToSignOut } from '../features/settings/navigation'
import ShellIcon from '../components/PrksIcon.vue'
import { t } from '../i18n'

// Only a password sign-in has an account to show; loopback-owner mode has none.
const shown = ref(false)
const open = ref(false)
const name = ref('')
const signingOut = ref(false)
const failed = ref(false)
const trigger = ref<HTMLElement | null>(null)
let pending: (() => void) | null = null

const stopWatchingMode = onSignInModeLearned(async () => {
  shown.value = await canSignOut()
})
onMounted(async () => {
  shown.value = await canSignOut()
})
onUnmounted(stopWatchingMode)

async function onOpen(isOpen: boolean): Promise<void> {
  if (!isOpen || name.value) return
  try {
    name.value = await getAccountName()
  } catch {
    // Offline, the menu works without the name.
  }
}

async function signOut(): Promise<void> {
  if (signingOut.value) return
  signingOut.value = true
  failed.value = false
  try {
    // A shared device removes the account's data on sign-out; Settings shows unsent work first.
    if ((await deviceTrust()) !== 'trusted') {
      signingOut.value = false
      openSettingsToSignOut()
      return
    }
    if (!(await signOutThisBrowser())) signingOut.value = false
  } catch {
    signingOut.value = false
    failed.value = true
  }
}

function onMenuKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return
  // Reka keeps Tab inside an open menu. From the button, the browser finds the next control.
  event.stopPropagation()
  trigger.value?.focus({ preventScroll: true })
  if (!event.shiftKey) return
  event.preventDefault()
  open.value = false
}

/** The action runs after focus is back on the button, so a dialog it opens returns focus there. */
function onCloseAutoFocus(): void {
  const action = pending
  pending = null
  if (action) queueMicrotask(action)
}
</script>

<template>
  <DropdownMenuRoot v-if="shown" v-model:open="open" :modal="false" @update:open="onOpen">
    <DropdownMenuTrigger as-child>
      <button
        id="prks-account-btn"
        ref="trigger"
        type="button"
        class="prks-icon-btn prks-icon-btn--ghost"
        :aria-label="t('shell.account.label')"
        :title="failed ? t('shell.signOut.failed') : t('shell.account.label')"
        :disabled="signingOut"
      >
        <ShellIcon class="ribbon-btn__icon" name="user" size="ribbon" />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuPortal>
      <DropdownMenuContent
        id="prks-account-menu"
        class="prks-workspace-menu"
        side="bottom"
        align="start"
        :side-offset="4"
        :collision-padding="8"
        loop
        @close-auto-focus="onCloseAutoFocus"
        @keydown.capture="onMenuKeydown"
      >
        <DropdownMenuLabel v-if="name" class="prks-workspace-menu__heading">{{ t('shell.account.signedInAs', { name }) }}</DropdownMenuLabel>
        <DropdownMenuItem as="button" type="button" class="prks-workspace-menu__item" @select="pending = () => openSettingsTo('account')">
          <span class="prks-workspace-menu__icon" aria-hidden="true"><ShellIcon name="settings" size="sm" /></span>
          <span class="prks-workspace-menu__label">{{ t('shell.account.settings') }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem id="prks-sign-out-btn" as="button" type="button" class="prks-workspace-menu__item" @select="pending = signOut">
          <span class="prks-workspace-menu__icon" aria-hidden="true"><ShellIcon name="log-out" size="sm" /></span>
          <span class="prks-workspace-menu__label">{{ t('shell.signOut.label') }}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </DropdownMenuRoot>
  <span v-if="failed" class="prks-sr-only" role="alert">{{ t('shell.signOut.failed') }}</span>
</template>
