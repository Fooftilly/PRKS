<script setup lang="ts">
import { openSyncDiagnostics } from '../features/settings/open-sync-diagnostics'
import { computed, nextTick, onUnmounted, ref, watch } from 'vue'
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuTrigger,
  PopoverContent,
  PopoverPortal,
  PopoverRoot,
  PopoverTrigger,
} from 'reka-ui'
import PrksButton from '../components/PrksButton.vue'
import LibraryRoleStatus from '../features/library-role/LibraryRoleStatus.vue'
import { readOnly } from '../features/library-role/role'
import PrksIconButton from '../components/PrksIconButton.vue'
import { CREATE_ACTIONS, paletteShortcutHint, processingName, syncQueueLabel, useAppChrome } from './chrome'
import { t } from '../i18n'
import { promptProject } from '../features/projects/intents'
import LookIcon from '../features/looks/LookIcon.vue'
import { pinHash, pinIcon, pinKey, pinned } from '../features/pins/pins'
import { PROJECTS_LINK, PROCESSING_LINK, RAIL_LINKS, navLinkLabel } from './catalog'
import type { CreateAction, MissingBrowserFeature } from './chrome'
import ShellIcon from '../components/PrksIcon.vue'
import { startNewFileOnPaper } from '../features/add-by-identifier/start'
import { createNamedRecord, recordOpener } from './create-record'

const RAIL_PINS = 4
const chrome = useAppChrome()
const hasShell = !!document.getElementById('app-container')

const menuOpen = ref(false)
watch(readOnly, () => { menuOpen.value = false })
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
const FEATURE_NOTICES = [
  { feature: 'secure-context', icon: 'triangle-alert', labelKey: 'shell.ribbon.notSecure', detailKey: 'shell.ribbon.notSecureDetail' },
  { feature: 'indexeddb', icon: 'hard-drive', labelKey: 'shell.ribbon.noIndexedDB', detailKey: 'shell.ribbon.noIndexedDBDetail' },
  { feature: 'service-worker', icon: 'cloud-off', labelKey: 'shell.ribbon.noServiceWorker', detailKey: 'shell.ribbon.noServiceWorkerDetail' },
] as const satisfies readonly { feature: MissingBrowserFeature; icon: string; labelKey: string; detailKey: string }[]
const featureNotices = computed(() =>
  FEATURE_NOTICES.filter((notice) => (chrome.value.missingFeatures || []).includes(notice.feature)),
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

function openSignIn(): void {
  window.prksOpenSignIn?.()
}

function newFile(event: MouseEvent): void {
  // WebKit does not focus a clicked button, so the dialog cannot infer its return target.
  window.openModal?.('work-modal', { returnFocus: event.currentTarget as HTMLElement })
}

// The phone bar and the rail hold different destinations, and focus follows what each one shows.
const phoneQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 640px)') : null
const phone = ref(!!phoneQuery?.matches)
const onPhoneChange = () => {
  phone.value = !!phoneQuery?.matches
}
phoneQuery?.addEventListener('change', onPhoneChange)
onUnmounted(() => phoneQuery?.removeEventListener('change', onPhoneChange))
const compact = ref(false)
const railLabel = computed(() => compact.value ? t('shell.nav.expand') : t('shell.nav.collapse'))
function moreNavigation(): void {
  if (compact.value && window.matchMedia('(min-width: 901px)').matches) {
    compact.value = false
    void nextTick(() => document.querySelector<HTMLButtonElement>('.ribbon-rail-toggle')?.focus())
  } else toggleSidebar()
}
function settings(): void {
  window.openModal?.('settings-modal')
}
const mobileTrigger = ref<HTMLElement | null>(null)
let pending: CreateAction | null = null

function showCreate(event: MouseEvent): void {
  mobileTrigger.value = event.currentTarget as HTMLElement
  menuOpen.value = true
}

function onSelect(action: CreateAction): void {
  pending = action
}

function createProject(): void {
  if (window.prksIsModalConfirmOpen?.()) return
  const { current, open } = recordOpener()
  void promptProject(current, open)
}

/** APG menu button: every opening, pointer included, lands on the first item. */
function onOpenAutoFocus(event: Event): void {
  event.preventDefault()
  const content = event.target instanceof HTMLElement ? event.target : null
  content?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true })
}

/** Focus the initiating button before the dialog records its return target. */
function onCloseAutoFocus(event: Event): void {
  const action = pending
  pending = null
  const trigger = mobileTrigger.value
  mobileTrigger.value = null
  if (!action && !trigger) return
  event.preventDefault()
  ;(trigger ?? chevron.value)?.focus({ preventScroll: true })
  if (action?.id === 'new-book') startNewFileOnPaper()
  if (action?.modalId) window.openModal?.(action.modalId)
  else if (action?.id === 'new-project') createProject()
  else if (action?.id === 'new-note') void window.prksCreateNoteFlow?.()
  else if (action?.record) void createNamedRecord(action.record)
  else if (action?.id === 'import') window.prksNavigate?.(PROCESSING_LINK.href)
}

/**
 * The menu is portaled to the body, so Tab acts as if it sat right after
 * the initiating button. Let forward Tab keep the next control focused.
 */
function onMenuKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return
  // Reka keeps Tab inside an open menu.
  event.stopPropagation()
  const trigger = mobileTrigger.value ?? chevron.value
  trigger?.focus({ preventScroll: true })
  if (!event.shiftKey) {
    mobileTrigger.value = null
    return
  }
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

</script>

<template>
  <div class="top-ribbon__left">
    <PrksIconButton class="ribbon-rail-toggle" variant="ghost" :label="railLabel" :title="railLabel"
      aria-controls="sidebar" :aria-expanded="!compact" @click="compact = !compact">
      <ShellIcon :name="compact ? 'panel-left-open' : 'panel-left-close'" size="ribbon" />
    </PrksIconButton>
    <a href="#/folders" class="ribbon-brand"><img :src="'/logo.svg'" alt="" width="26" height="26">PRKS</a>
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
    <PrksButton icon="telescope" class="ribbon-shortcut" @click="createProject">{{ t('projects.index.new') }}</PrksButton>
    <a class="prks-btn prks-btn--secondary ribbon-shortcut" :href="PROCESSING_LINK.href">
      <ShellIcon name="inbox" size="nav" />{{ t('shell.imports') }}
    </a>
    <div ref="split" class="prks-split-btn" id="prks-ribbon-create">
      <PrksButton
        id="prks-ribbon-new-file"
        class="ribbon-btn prks-split-btn__main"
        variant="primary"
        :title="t('shell.ribbon.newFile')"
        @click="newFile"
      >
        <ShellIcon class="ribbon-btn__icon" name="filePlus" size="ribbon" />
        <span class="ribbon-btn__label">{{ t('shell.ribbon.newFile') }}</span>
      </PrksButton>
      <DropdownMenuRoot v-model:open="menuOpen" :modal="false">
        <DropdownMenuTrigger as-child>
          <button
            ref="chevron"
            type="button"
            id="prks-ribbon-new-more"
            class="prks-btn prks-btn--primary ribbon-btn prks-split-btn__chevron"
            :title="t('shell.ribbon.more')"
            :aria-label="t('shell.ribbon.moreCreate')"
            :aria-expanded="!mobileTrigger && menuOpen"
          >
            <ShellIcon class="ribbon-btn__icon" name="chevron-down" size="ribbon" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent
            id="prks-create-menu"
            class="prks-workspace-menu"
            :reference="mobileTrigger ?? split ?? undefined"
            :side="mobileTrigger ? 'top' : 'bottom'"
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
              @select="onSelect(action)"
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
    <LibraryRoleStatus />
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
    <div v-if="online && chrome.signedOut" id="prks-signed-out" class="prks-signed-out">
      <span class="prks-connectivity-indicator" role="status">{{ t('shell.ribbon.signedOut') }}</span>
      <PrksButton size="sm" data-prks-action="sign-in" @click="openSignIn">{{ t('signIn.submit') }}</PrksButton>
    </div>
    <div class="prks-feature-notices" role="status">
      <PopoverRoot v-if="featureNotices.length">
        <PopoverTrigger as-child>
          <button type="button" class="prks-feature-notices__button">
            <span
              v-for="notice in featureNotices"
              :key="notice.feature"
              class="prks-connectivity-indicator prks-feature-notice"
              :data-prks-missing-feature="notice.feature"
            >
              <span class="prks-connectivity-indicator__icon" aria-hidden="true">
                <ShellIcon :name="notice.icon" size="sm" />
              </span>
              <span class="prks-feature-notice__label">{{ t(notice.labelKey) }}</span>
              <span class="prks-sr-only">{{ t(notice.detailKey) }}</span>
            </span>
          </button>
        </PopoverTrigger>
        <PopoverPortal>
          <PopoverContent
            class="prks-feature-notice__detail"
            side="bottom"
            align="end"
            :side-offset="4"
            :collision-padding="8"
          >
            <p v-for="notice in featureNotices" :key="notice.feature">{{ t(notice.detailKey) }}</p>
          </PopoverContent>
        </PopoverPortal>
      </PopoverRoot>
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
      :label="t('shell.ribbon.detailsPanel')"
      :title="t('shell.ribbon.details')"
      aria-controls="right-panel"
      :aria-expanded="chrome.detailsOpen ? 'true' : 'false'"
      @click="toggleDetails"
    >
      <ShellIcon class="ribbon-btn__icon" name="info" size="ribbon" />
      <span class="prks-sr-only">{{ t('shell.ribbon.details') }}</span>
    </PrksIconButton>
  </div>
  <Teleport v-if="hasShell" to="#app-container">
    <nav class="prks-quick-nav" :class="{ 'prks-quick-nav--compact': compact }" :aria-label="t('shell.navigation')">
      <a v-if="phone" href="#/folders" :aria-current="chrome.activeHref === '#/folders' ? 'page' : undefined">
        <ShellIcon name="folder" size="nav" />{{ t('shell.nav.library') }}
      </a>
      <PrksButton variant="ghost" @click="openPalette"><ShellIcon name="search" size="nav" />{{ t('shell.searchAction') }}</PrksButton>
      <PrksButton variant="ghost" class="quick-new" aria-haspopup="menu" :aria-expanded="!!mobileTrigger && menuOpen" :aria-controls="mobileTrigger && menuOpen ? 'prks-create-menu' : undefined" @click="showCreate">
        <span class="quick-new__icons" aria-hidden="true">
          <ShellIcon name="plus" size="nav" />
          <ShellIcon :name="mobileTrigger && menuOpen ? 'chevron-down' : 'chevron-up'" size="sm" />
        </span>
        {{ t('shell.newAction') }}
      </PrksButton>
      <a v-if="phone" :href="PROJECTS_LINK.href" :aria-current="chrome.activeHref === PROJECTS_LINK.href ? 'page' : undefined">
        <ShellIcon :name="PROJECTS_LINK.icon" size="nav" />{{ navLinkLabel(PROJECTS_LINK) }}
      </a>
      <template v-if="!phone">
        <a v-for="pin in pinned.slice(0, RAIL_PINS)" :key="pinKey(pin)" class="rail-pin" :href="pinHash(pin)" :title="pin.title || t('pins.untitled')">
          <LookIcon :color="pin.color" :symbol="pin.symbol" :fallback="pinIcon(pin)" size="nav" />
          <span class="rail-pin__label">{{ pin.title || t('pins.untitled') }}</span>
        </a>
        <a v-for="link in RAIL_LINKS" :key="link.href" :href="link.href"
          :aria-current="chrome.activeHref === link.href ? 'page' : undefined"
          :aria-label="link === PROCESSING_LINK ? processingName(chrome.processingCount) : undefined">
          <span class="rail-icon">
            <ShellIcon :name="link.icon" size="nav" />
            <span v-if="link === PROCESSING_LINK && chrome.processingCount" class="prks-nav-attention" data-prks-role="rail-processing-badge">{{ chrome.processingCount }}</span>
          </span>
          {{ navLinkLabel(link) }}
        </a>
      </template>
      <PrksButton v-if="!phone" variant="ghost" class="rail-settings" @click="settings">
        <ShellIcon name="settings" size="nav" />{{ t('shell.nav.settings') }}
      </PrksButton>
      <PrksButton variant="ghost" aria-controls="sidebar" :aria-expanded="chrome.sidebarOpen" @click="moreNavigation">
        <ShellIcon name="menu" size="nav" />{{ t('shell.ribbon.more') }}
      </PrksButton>
    </nav>
  </Teleport>
</template>
