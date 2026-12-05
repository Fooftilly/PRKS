<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import PrksButton from '../components/PrksButton.vue'
import PrksIconButton from '../components/PrksIconButton.vue'
import { CREATE_ACTIONS, paletteShortcutHint, syncQueueLabel, useAppChrome } from './chrome'
import { t } from '../i18n'
import ShellIcon from './ShellIcon.vue'

const chrome = useAppChrome()

const open = ref(false)
const menuIndex = ref(0)
const chevron = ref<HTMLButtonElement | null>(null)
const split = ref<HTMLElement | null>(null)
const menu = ref<HTMLElement | null>(null)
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

function itemButtons(): HTMLButtonElement[] {
  const root = menu.value
  if (!root) return []
  return Array.from(root.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
}

function positionMenu(): void {
  const node = menu.value
  const anchor = split.value
  if (!node || !anchor) return
  const rect = anchor.getBoundingClientRect()
  const vw = document.documentElement?.clientWidth || window.innerWidth || 800
  const vh = document.documentElement?.clientHeight || window.innerHeight || 600
  const mw = node.offsetWidth || 200
  const mh = node.offsetHeight || 160
  let x = rect.left
  let y = rect.bottom
  if (x + mw > vw - 8) x = Math.max(8, vw - mw - 8)
  if (y + mh > vh - 8) y = Math.max(8, rect.top - mh)
  if (x < 8) x = 8
  if (y < 8) y = 8
  node.style.left = Math.round(x) + 'px'
  node.style.top = Math.round(y) + 'px'
}

function setActive(index: number): void {
  const items = itemButtons()
  if (!items.length) return
  let next = index
  if (next < 0) next = items.length - 1
  if (next >= items.length) next = 0
  menuIndex.value = next
  items.forEach((btn, n) => {
    btn.classList.toggle('is-active', n === next)
    btn.tabIndex = n === next ? 0 : -1
  })
  items[next]?.focus()
}

function closeMenu(restore = true): void {
  if (!open.value) return
  open.value = false
  const target = chevron.value
  const active = document.activeElement
  const focusLost = !active || active === document.body || ownsFocus(active)
  if (restore && focusLost && target && document.contains(target)) target.focus({ preventScroll: true })
}

async function openMenu(): Promise<void> {
  if (open.value) {
    closeMenu()
    return
  }
  open.value = true
  menuIndex.value = 0
  await nextTick()
  window.prksRefreshIcons?.(menu.value)
  positionMenu()
  setActive(0)
}

function runAction(modalId: string): void {
  closeMenu()
  window.openModal?.(modalId)
}

function newFile(): void {
  if (open.value) closeMenu(false)
  window.openModal?.('work-modal')
}

function onChevronClick(event: MouseEvent): void {
  event.preventDefault()
  event.stopPropagation()
  void openMenu()
}

function onChevronKey(event: KeyboardEvent): void {
  if (event.key !== 'ArrowDown' && event.key !== 'Enter' && event.key !== ' ') return
  if (open.value) return
  event.preventDefault()
  void openMenu()
}

function onDocPointer(event: Event): void {
  if (!open.value) return
  const target = event.target
  if (!(target instanceof Node)) return
  if (menu.value?.contains(target)) return
  if (chevron.value && (chevron.value === target || chevron.value.contains(target))) return
  closeMenu()
}

function ownsFocus(node: unknown): boolean {
  if (!(node instanceof Node)) return false
  return !!menu.value?.contains(node) || !!chevron.value?.contains(node)
}

function onDocFocus(event: FocusEvent): void {
  if (open.value && !ownsFocus(event.target)) closeMenu(false)
}

function onDocKey(event: KeyboardEvent): void {
  if (!open.value || !ownsFocus(document.activeElement)) return
  if (event.key === 'Escape') {
    event.preventDefault()
    closeMenu()
    return
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    setActive(menuIndex.value + 1)
    return
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault()
    setActive(menuIndex.value - 1)
    return
  }
  if (event.key === 'Home') {
    event.preventDefault()
    setActive(0)
    return
  }
  if (event.key === 'End') {
    event.preventDefault()
    setActive(itemButtons().length - 1)
    return
  }
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    const items = itemButtons()
    const focused = event.target instanceof HTMLButtonElement && items.includes(event.target)
      ? event.target
      : items[menuIndex.value]
    const id = focused?.getAttribute('data-create-id')
    const action = CREATE_ACTIONS.find((item) => item.id === id)
    if (action) runAction(action.modalId)
  }
}

watch(open, (isOpen) => {
  if (isOpen) {
    document.addEventListener('pointerdown', onDocPointer, true)
    document.addEventListener('keydown', onDocKey, true)
    document.addEventListener('focusin', onDocFocus, true)
    return
  }
  removeDocListeners()
})

function removeDocListeners(): void {
  document.removeEventListener('pointerdown', onDocPointer, true)
  document.removeEventListener('keydown', onDocKey, true)
  document.removeEventListener('focusin', onDocFocus, true)
}

onUnmounted(removeDocListeners)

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
      <button
        ref="chevron"
        type="button"
        id="prks-ribbon-new-more"
        class="prks-btn prks-btn--secondary ribbon-btn prks-split-btn__chevron"
        :title="t('shell.ribbon.more')"
        :aria-label="t('shell.ribbon.moreCreate')"
        aria-haspopup="menu"
        :aria-expanded="open ? 'true' : 'false'"
        aria-controls="prks-create-menu"
        @click="onChevronClick"
        @keydown="onChevronKey"
      >
        <ShellIcon class="ribbon-btn__icon" name="chevron-down" size="ribbon" />
      </button>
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
  <Teleport to="body">
    <div
      id="prks-create-menu"
      ref="menu"
      class="prks-workspace-menu"
      role="menu"
      :aria-label="t('shell.ribbon.create')"
      :hidden="!open"
    >
      <button
        v-for="(action, index) in CREATE_ACTIONS"
        :key="action.id"
        type="button"
        class="prks-workspace-menu__item"
        role="menuitem"
        :data-create-id="action.id"
        :class="{ 'is-active': open && index === menuIndex }"
        :tabindex="open && index === menuIndex ? 0 : -1"
        @click.prevent.stop="runAction(action.modalId)"
      >
        <span class="prks-workspace-menu__icon" aria-hidden="true">
          <ShellIcon :name="action.icon" size="sm" extra-class="prks-workspace-menu__icon-svg" />
        </span>
        <span class="prks-workspace-menu__label">{{ t(action.labelKey) }}</span>
      </button>
    </div>
  </Teleport>
</template>
