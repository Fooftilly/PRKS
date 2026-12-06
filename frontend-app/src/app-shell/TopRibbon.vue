<script setup lang="ts">
import { computed, ref } from 'vue'
import { DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuRoot, DropdownMenuTrigger } from 'reka-ui'
import PrksButton from '../components/PrksButton.vue'
import PrksIconButton from '../components/PrksIconButton.vue'
import { CREATE_ACTIONS, paletteShortcutHint, syncQueueLabel, useAppChrome } from './chrome'
import { t } from '../i18n'
import ShellIcon from './ShellIcon.vue'

const chrome = useAppChrome()

const menuOpen = ref(false)
const chevron = ref<HTMLButtonElement | null>(null)
const split = ref<HTMLElement | null>(null)
const shortcutHint = computed(paletteShortcutHint)

const online = computed(() => {
  const state = chrome.value.connectivity
  return state !== 'offline' && state !== 'reconnecting'
})
const connectivityLabel = computed(() =>
  chrome.value.connectivity === 'reconnecting' ? t('shell.ribbon.reconnecting') : t('shell.ribbon.offline'),
)
const syncQueue = computed(() => chrome.value.syncQueue)
const syncVisible = computed(() => {
  const queue = syncQueue.value
  return !!queue && queue.count > 0
})
const syncBadge = computed(() => {
  const queue = syncQueue.value
  if (!queue || queue.count <= 0) return ''
  return window.prksNavAttentionBadgeHtml?.({ count: queue.count, ariaLabel: syncQueueLabel(queue) }) ?? ''
})

function newFile(event: MouseEvent): void {
  // WebKit does not focus a clicked button, so the dialog cannot infer its return target.
  window.openModal?.('work-modal', { returnFocus: event.currentTarget as HTMLElement })
}

let pendingModal: string | null = null

function onSelect(modalId: string): void {
  pendingModal = modalId
}

/** APG menu button: every opening, pointer included, lands on the first item. */
function onOpenAutoFocus(event: Event): void {
  event.preventDefault()
  const content = event.target instanceof HTMLElement ? event.target : null
  content?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true })
}

/** The dialog records the chevron as its focus return target, so focus it before opening. */
function onCloseAutoFocus(event: Event): void {
  const modalId = pendingModal
  pendingModal = null
  if (modalId == null) return
  event.preventDefault()
  chevron.value?.focus({ preventScroll: true })
  window.openModal?.(modalId)
}

/**
 * The menu is portaled to the body, so Tab acts as if it sat right after the
 * chevron (APG menu): Shift+Tab lands on the chevron, Tab moves on from it.
 */
function onMenuKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return
  // Reka keeps Tab inside an open menu.
  event.stopPropagation()
  chevron.value?.focus({ preventScroll: true })
  if (!event.shiftKey) return
  event.preventDefault()
  menuOpen.value = false
}

function openPalette(): void {
  window.prksOpenCommandPalette?.({ scope: 'all' })
}

function toggleSidebar(): void {
  window.prksToggleSidebarDrawer?.()
}

function toggleDetails(): void {
  window.prksToggleRightPanelOverlay?.()
}

function openSyncDiagnostics(): void {
  window.openModal?.('settings-modal')
  const diag = document.querySelector('[data-prks-settings-category="diagnostics"]')
  if (diag instanceof HTMLElement) diag.click()
}
</script>

<template>
  <div class="top-ribbon__left">
    <PrksIconButton
      id="prks-mobile-nav-btn"
      variant="ghost"
      :label="t('shell.ribbon.openNavigation')"
      :title="t('shell.ribbon.menu')"
      aria-controls="sidebar"
      :aria-expanded="chrome.sidebarOpen ? 'true' : 'false'"
      @click="toggleSidebar"
    >
      <ShellIcon class="ribbon-btn__icon" name="menu" size="ribbon" />
      <span class="prks-sr-only">{{ t('shell.ribbon.menu') }}</span>
    </PrksIconButton>
  </div>
  <div class="top-ribbon__center" :aria-label="t('shell.ribbon.quickActions')">
    <button
      type="button"
      id="prks-command-palette-launch"
      class="prks-palette-launch"
      :title="t('shell.ribbon.searchOrJumpTitle')"
      :aria-label="t('shell.ribbon.searchOrJumpLabel', { shortcut: shortcutHint })"
      aria-haspopup="dialog"
      data-palette-bound="1"
      @click="openPalette"
    >
      <span class="prks-palette-launch__icon" aria-hidden="true">
        <ShellIcon name="search" size="ribbon" />
      </span>
      <span class="prks-palette-launch__label">{{ t('shell.ribbon.searchOrJump') }}</span>
      <kbd class="prks-palette-launch__hint" data-palette-shortcut-hint>{{ shortcutHint }}</kbd>
    </button>
    <div ref="split" class="prks-split-btn" id="prks-ribbon-create">
      <PrksButton
        id="prks-ribbon-new-file"
        class="ribbon-btn prks-split-btn__main"
        variant="secondary"
        :title="t('shell.ribbon.newFile')"
        @click="newFile"
      >
        <ShellIcon class="ribbon-btn__icon" name="plus" size="ribbon" />
        <span class="ribbon-btn__label">{{ t('shell.ribbon.newFile') }}</span>
      </PrksButton>
      <DropdownMenuRoot v-model:open="menuOpen" :modal="false">
        <DropdownMenuTrigger as-child>
          <button
            ref="chevron"
            type="button"
            id="prks-ribbon-new-more"
            class="prks-btn prks-btn--secondary ribbon-btn prks-split-btn__chevron"
            :title="t('shell.ribbon.more')"
            :aria-label="t('shell.ribbon.moreCreate')"
          >
            <ShellIcon class="ribbon-btn__icon" name="chevron-down" size="ribbon" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent
            id="prks-create-menu"
            class="prks-workspace-menu"
            :reference="split ?? undefined"
            side="bottom"
            align="start"
            :side-offset="0"
            :collision-padding="8"
            loop
            @open-auto-focus="onOpenAutoFocus"
            @close-auto-focus="onCloseAutoFocus"
            @keydown.capture="onMenuKeydown"
          >
            <DropdownMenuItem
              v-for="action in CREATE_ACTIONS"
              :key="action.id"
              as="button"
              type="button"
              class="prks-workspace-menu__item"
              :data-create-id="action.id"
              @select="onSelect(action.modalId)"
            >
              <span class="prks-workspace-menu__icon" aria-hidden="true">
                <ShellIcon :name="action.icon" size="sm" extra-class="prks-workspace-menu__icon-svg" />
              </span>
              <span class="prks-workspace-menu__label">{{ t(action.labelKey) }}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenuRoot>
    </div>
  </div>
  <div class="top-ribbon__right">
    <div
      id="prks-connectivity-indicator"
      class="prks-connectivity-indicator"
      :class="{
        hidden: online,
        'prks-connectivity-indicator--reconnecting': chrome.connectivity === 'reconnecting',
      }"
      role="status"
      aria-live="polite"
      :hidden="online"
    >
      <span class="prks-connectivity-indicator__icon" aria-hidden="true">
        <ShellIcon name="wifi-off" size="sm" />
      </span>
      <span class="prks-connectivity-indicator__label" id="prks-connectivity-indicator-label">{{ connectivityLabel }}</span>
    </div>
    <button
      type="button"
      id="prks-sync-queue-cue"
      class="prks-sync-queue-cue"
      :class="{ hidden: !syncVisible }"
      :hidden="!syncVisible"
      :aria-label="syncVisible && syncQueue ? syncQueueLabel(syncQueue) : t('shell.ribbon.queuedChanges')"
      :title="t('shell.ribbon.openDiagnostics')"
      @click="openSyncDiagnostics"
    >
      <span class="prks-sync-queue-cue__icon" aria-hidden="true">
        <ShellIcon name="cloud-upload" size="sm" />
      </span>
      <span data-prks-role="sync-queue-badge" v-html="syncBadge"></span>
    </button>
    <PrksIconButton
      id="prks-mobile-details-btn"
      variant="ghost"
      :label="t('shell.ribbon.openDetails')"
      :title="t('shell.ribbon.details')"
      aria-controls="right-panel"
      :aria-expanded="chrome.detailsOpen ? 'true' : 'false'"
      @click="toggleDetails"
    >
      <ShellIcon class="ribbon-btn__icon" name="info" size="ribbon" />
      <span class="prks-sr-only">{{ t('shell.ribbon.details') }}</span>
    </PrksIconButton>
  </div>
</template>
