<script setup lang="ts">
import { computed, ref } from 'vue'
import PrksIconButton from '../components/PrksIconButton.vue'
import {
  GROUP_LINK,
  LIBRARY_LINKS,
  PEOPLE_INDEX,
  PROCESSING_LINK,
  RECENT_LINK,
  RESEARCH_LINKS,
  allNavTargets,
  peopleRoleLinks,
  progressLinks,
} from './catalog'
import {
  activeNavHref,
  disclosureContainsCurrent,
  disclosureExpanded,
  peopleToggleLabel,
  processingName,
  toggleNavDisclosure,
  useAppChrome,
  type NavFamily,
} from './chrome'
import PinnedPlaces from '../features/pins/PinnedPlaces.vue'
import { pinHash, pinned } from '../features/pins/pins'
import AccountMenu from './AccountMenu.vue'
import SidebarLink from './SidebarLink.vue'
import ShellIcon from '../components/PrksIcon.vue'
import { t } from '../i18n'

const chrome = useAppChrome()

const localEpoch = ref(0)
const targets = allNavTargets()
const peopleChildren = [...peopleRoleLinks(), GROUP_LINK]
const progressNav = progressLinks()

/** The pinned place that is open. It is the one current destination then. */
const pinHref = computed(() => {
  const open = chrome.value.route?.canonicalHash?.split('?')[0]
  return pinned.value.map(pinHash).find((href) => href === open) ?? null
})

const currentHref = computed(() => {
  void localEpoch.value
  if (pinHref.value) return null
  return activeNavHref(targets, chrome.value)
})

function familyOpen(which: NavFamily): boolean {
  void localEpoch.value
  void chrome.value.disclosureRevision
  void chrome.value.route
  return disclosureExpanded(which, chrome.value.route)
}

function familyContains(which: NavFamily): boolean {
  void localEpoch.value
  void chrome.value.disclosureRevision
  void chrome.value.route
  return disclosureContainsCurrent(which, chrome.value.route)
}

const peopleOpen = computed(() => familyOpen('people'))
const progressOpen = computed(() => familyOpen('progress'))
const peopleContains = computed(() => familyContains('people'))
const progressContains = computed(() => familyContains('progress'))
const peopleLabel = computed(() => peopleToggleLabel(peopleOpen.value))

function isCurrent(href: string): boolean {
  return currentHref.value === href
}

function onToggle(which: NavFamily, event: MouseEvent): void {
  event.preventDefault()
  event.stopPropagation()
  toggleNavDisclosure(which, chrome.value.route)
  localEpoch.value += 1
}

function openSettings(): void {
  window.openModal?.('settings-modal')
}

function toggleSidebar(forceOpen?: boolean): void {
  window.prksToggleSidebarDrawer?.(forceOpen)
}
</script>

<template>
  <div class="sidebar-header sidebar-header--split">
    <a href="#/folders" class="sidebar-brand">
      <img class="logo sidebar-logo" :src="'/logo.svg'" alt="" width="32" height="32" fetchpriority="high" decoding="async">
      <div>
        <p class="sidebar-brand__name">PRKS</p>
        <p>{{ t('shell.brand.tagline') }}</p>
        <p class="sidebar-caption-sm">{{ t('shell.brand.taglineSecond') }}</p>
      </div>
      <span class="prks-sr-only">{{ t('shell.brand.home') }}</span>
    </a>
    <div class="sidebar-header__actions">
      <PrksIconButton
        id="prks-sidebar-expand-btn"
        variant="ghost"
        :label="t('shell.nav.expand')"
        :title="t('shell.nav.expand')"
        @click="toggleSidebar(true)"
      >
        <ShellIcon class="ribbon-btn__icon" name="panel-left-open" size="ribbon" />
      </PrksIconButton>
      <PrksIconButton
        id="prks-sidebar-collapse-btn"
        variant="ghost"
        :label="t('shell.nav.collapse')"
        :title="t('shell.nav.collapse')"
        @click="toggleSidebar(false)"
      >
        <ShellIcon class="ribbon-btn__icon" name="panel-left-close" size="ribbon" />
      </PrksIconButton>
      <AccountMenu />
      <PrksIconButton
        class="settings-btn"
        variant="ghost"
        :label="t('shell.nav.settings')"
        :title="t('shell.nav.settings')"
        @click="openSettings"
      >
        <ShellIcon class="ribbon-btn__icon" name="settings" size="ribbon" />
      </PrksIconButton>
    </div>
  </div>

  <ul class="nav-menu">
    <PinnedPlaces :current-href="pinHref" />
    <li class="nav-section">{{ t('shell.nav.now') }}</li>
    <li><SidebarLink :link="RECENT_LINK" :current="isCurrent(RECENT_LINK.href)" /></li>
    <li
      class="nav-disclosure"
      :class="{ 'nav-disclosure--open': progressOpen, 'nav-disclosure--contains-current': progressContains }"
      data-nav-disclosure="progress"
    >
      <div class="nav-disclosure__row">
        <button
          type="button"
          class="nav-link nav-disclosure__toggle--full"
          data-nav-disclosure-toggle="progress"
          :aria-expanded="progressOpen ? 'true' : 'false'"
          aria-controls="prks-nav-progress-children"
          :title="t('shell.nav.progress')"
          @click="onToggle('progress', $event)"
        >
          <ShellIcon class="nav-link__icon" name="list" size="nav" />
          <span class="nav-link__label">{{ t('shell.nav.progress') }}</span>
          <ShellIcon name="chevron-down" size="navSub" extra-class="nav-disclosure__chevron" />
        </button>
      </div>
      <ul id="prks-nav-progress-children" class="nav-disclosure__children" :hidden="!progressOpen">
        <li v-for="link in progressNav" :key="link.href">
          <SidebarLink :link="link" :current="isCurrent(link.href)" sub />
        </li>
      </ul>
    </li>
    <li>
      <SidebarLink :link="PROCESSING_LINK" :current="isCurrent(PROCESSING_LINK.href)" :aria-label="processingName(chrome.processingCount)" data-prks-role="nav-processing">
        <span v-if="chrome.processingCount" class="prks-nav-attention" data-prks-role="nav-processing-badge">{{ chrome.processingCount }}</span>
      </SidebarLink>
    </li>

    <li class="nav-section">{{ t('shell.nav.research') }}</li>
    <li v-for="link in RESEARCH_LINKS" :key="link.href">
      <SidebarLink :link="link" :current="isCurrent(link.href)" />
    </li>

    <li class="nav-section">{{ t('shell.nav.library') }}</li>
    <template v-for="link in LIBRARY_LINKS" :key="link.href">
      <li
        v-if="link === PEOPLE_INDEX"
        class="nav-disclosure"
        :class="{ 'nav-disclosure--open': peopleOpen, 'nav-disclosure--contains-current': peopleContains }"
        data-nav-disclosure="people"
      >
        <div class="nav-disclosure__row">
          <SidebarLink class="nav-disclosure__link" :link="link" :current="isCurrent(link.href)" />
          <button
            type="button"
            class="nav-disclosure__toggle"
            data-nav-disclosure-toggle="people"
            :aria-expanded="peopleOpen ? 'true' : 'false'"
            aria-controls="prks-nav-people-children"
            :aria-label="peopleLabel"
            @click="onToggle('people', $event)"
          >
            <ShellIcon name="chevron-down" size="navSub" extra-class="nav-disclosure__chevron" />
          </button>
        </div>
        <ul id="prks-nav-people-children" class="nav-disclosure__children" :hidden="!peopleOpen">
          <li v-for="child in peopleChildren" :key="child.href">
            <SidebarLink :link="child" :current="isCurrent(child.href)" sub />
          </li>
        </ul>
      </li>
      <li v-else><SidebarLink :link="link" :current="isCurrent(link.href)" /></li>
    </template>
  </ul>
</template>
