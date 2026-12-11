<script setup lang="ts">
import { t } from '../../i18n'
import PrksButton from '../../components/PrksButton.vue'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { SETTINGS_CATEGORIES } from './categories'
import {
  activateSettingsCategory,
  bindSettingsNavOrientation,
  openSettingsToLastCategory,
  settingsActiveCategory,
  settingsNavOrientation,
  settingsOpenCount,
} from './navigation'
import SettingsAccount from './SettingsAccount.vue'
import SettingsBackup from './SettingsBackup.vue'
import SettingsDeployment from './SettingsDeployment.vue'
import SettingsDiagnostics from './SettingsDiagnostics.vue'
import SettingsExport from './SettingsExport.vue'
import SettingsGeneral from './SettingsGeneral.vue'
import SettingsMaintenance from './SettingsMaintenance.vue'
import SettingsPanel from './SettingsPanel.vue'
import SettingsReading from './SettingsReading.vue'
import SettingsStorage from './SettingsStorage.vue'

const search = ref('')
watch(settingsOpenCount, () => { search.value = '' })

// Index rendered, translated labels only. Never include input values or session data.
const matches = computed(() => {
  const query = search.value.trim().toLocaleLowerCase()
  if (!query) return []
  return SETTINGS_CATEGORIES.flatMap(({ id, labelKey }) => {
    const panel = document.getElementById('prks-settings-panel-' + id)
    const section = t(labelKey)
    const entries = [{ id, section, label: section, target: panel }]
    for (const node of panel?.querySelectorAll<HTMLElement>(
      '.prks-setting-row__label, label[for], [id^="prks-settings-"][id$="-heading"]',
    ) ?? []) {
      const label = node.textContent?.trim()
      if (!label || label === section) continue
      const control = node.getAttribute('for')
      entries.push({ id, section, label, target: control ? document.getElementById(control) : node })
    }
    return entries.filter(({ label }) => label.toLocaleLowerCase().includes(query))
  })
})

async function goTo(result: typeof matches.value[number]): Promise<void> {
  search.value = ''
  activateSettingsCategory(result.id)
  await nextTick()
  const node = result.target
  if (!node?.isConnected) return
  const target = node.closest('.prks-setting-row')?.querySelector<HTMLElement>('button') ?? node
  if (target.tabIndex < 0) target.tabIndex = -1
  target.focus({ preventScroll: true })
  target.scrollIntoView?.({ block: 'nearest' })
}

function clearSearch(event: KeyboardEvent): void {
  if (!search.value) return
  event.stopPropagation()
  search.value = ''
}

function onNavKeydown(event: KeyboardEvent): void {
  const nav = event.currentTarget
  if (!(nav instanceof HTMLElement)) return
  const tabs = Array.from(nav.querySelectorAll<HTMLButtonElement>('.prks-settings-nav__item'))
  const index = tabs.indexOf(document.activeElement as HTMLButtonElement)
  if (index === -1) return
  let nextIndex: number | null = null
  if (event.key === 'ArrowDown' || event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length
  else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length
  else if (event.key === 'Home') nextIndex = 0
  else if (event.key === 'End') nextIndex = tabs.length - 1
  if (nextIndex === null) return
  event.preventDefault()
  const next = tabs[nextIndex]
  activateSettingsCategory(next?.dataset.prksSettingsCategory, { focusTab: true })
}

onMounted(() => {
  bindSettingsNavOrientation()
  openSettingsToLastCategory()
})
</script>

<template>
  <div class="prks-settings-search">
    <input v-model="search" class="prks-input" type="search" autocomplete="off"
      :aria-label="t('settings.findSetting')" :placeholder="t('settings.findSetting')"
      @keydown.enter.prevent="matches[0] && goTo(matches[0])"
      @keydown.esc="clearSearch">
    <div v-if="search.trim()" class="prks-settings-results">
      <p v-if="!matches.length" role="status">{{ t('settings.noMatches') }}</p>
      <PrksButton v-for="(result, i) in matches" :key="i" variant="ghost" @click="goTo(result)">
        {{ result.label }} <span v-if="result.section !== result.label" class="meta-row">{{ result.section }}</span>
      </PrksButton>
    </div>
  </div>
  <div class="prks-settings-workspace">
    <nav
      id="prks-settings-nav"
      class="prks-settings-nav"
      role="tablist"
      :aria-orientation="settingsNavOrientation"
      :aria-label="t('settings.categories')"
      @keydown="onNavKeydown"
    >
      <button
        v-for="category in SETTINGS_CATEGORIES"
        :id="`prks-settings-tab-${category.id}`"
        :key="category.id"
        type="button"
        class="prks-settings-nav__item"
        :class="{ 'is-active': settingsActiveCategory === category.id }"
        role="tab"
        :aria-selected="settingsActiveCategory === category.id ? 'true' : 'false'"
        :tabindex="settingsActiveCategory === category.id ? 0 : -1"
        :aria-controls="`prks-settings-panel-${category.id}`"
        :data-prks-settings-category="category.id"
        @click="activateSettingsCategory(category.id)"
      >
        {{ t(category.labelKey) }}
      </button>
    </nav>
    <div id="prks-settings-content" class="prks-settings-content">
      <SettingsPanel category="general" :active="settingsActiveCategory === 'general'">
        <SettingsGeneral />
      </SettingsPanel>
      <SettingsPanel category="account" :active="settingsActiveCategory === 'account'">
        <SettingsAccount />
      </SettingsPanel>
      <SettingsPanel category="reading" :active="settingsActiveCategory === 'reading'">
        <SettingsReading />
      </SettingsPanel>
      <SettingsPanel category="export" :active="settingsActiveCategory === 'export'">
        <SettingsExport />
      </SettingsPanel>
      <SettingsPanel category="backup" :active="settingsActiveCategory === 'backup'">
        <SettingsBackup />
      </SettingsPanel>
      <SettingsPanel category="storage" :active="settingsActiveCategory === 'storage'">
        <SettingsStorage />
      </SettingsPanel>
      <SettingsPanel category="maintenance" :active="settingsActiveCategory === 'maintenance'">
        <SettingsMaintenance />
      </SettingsPanel>
      <SettingsPanel category="diagnostics" :active="settingsActiveCategory === 'diagnostics'">
        <SettingsDiagnostics />
      </SettingsPanel>
      <SettingsPanel category="deployment" :active="settingsActiveCategory === 'deployment'">
        <SettingsDeployment />
      </SettingsPanel>
    </div>
  </div>
</template>
