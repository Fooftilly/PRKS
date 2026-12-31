<script setup lang="ts">
import { t } from '../../i18n'
import PrksButton from '../../components/PrksButton.vue'
import PrksNameFilter from '../../components/PrksNameFilter.vue'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import { SETTINGS_CATEGORIES, SETTINGS_GROUPS, type SettingsCategoryId } from './categories'
import { useLibraryRole } from './library-role'
import { keyHas, keyIs, keyStarts, nameFilterKey } from '../name-filter'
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
import SettingsMembers from './SettingsMembers.vue'
import SettingsPanel from './SettingsPanel.vue'
import SettingsPlayers from './SettingsPlayers.vue'
import SettingsReading from './SettingsReading.vue'
import SettingsStorage from './SettingsStorage.vue'

const { owns, edits } = useLibraryRole()
const categories = computed(() => SETTINGS_CATEGORIES.filter(({ needs }) =>
  needs === 'owner' ? owns.value : needs === 'editor' ? edits.value : true))
const groups = computed(() => SETTINGS_GROUPS
  .map((group) => ({ ...group, items: categories.value.filter((category) => category.group === group.id) }))
  .filter((group) => group.items.length))
watch([categories, settingsActiveCategory], ([usable, active]) => {
  if (!usable.some(({ id }) => id === active)) activateSettingsCategory('general')
}, { flush: 'post' })

const search = ref('')
const resultList = ref<HTMLElement | null>(null)
watch(search, () => {
  if (resultList.value) resultList.value.scrollTop = 0
})
watch(settingsOpenCount, () => { search.value = ''; pendingControl = '' })
watch(settingsActiveCategory, () => { pendingControl = '' })

// Account controls are mounted only after the first visit and auth-mode read.
// Index their labels without starting a request or reading any field values.
const accountFields = [
  ['prks-account-current', 'settings.account.current', null],
  ['prks-account-new', 'settings.account.new', null],
  ['prks-account-again', 'settings.account.again', null],
  ['prks-settings-passkeys-heading', 'settings.passkeys.heading', null],
  ['prks-passkey-new-name', 'settings.passkeys.newName', 'settings.passkeys.heading'],
  ['prks-settings-recovery-codes-heading', 'settings.passkeys.codesHeading', null],
  ['prks-account-sessions-current', 'settings.account.sessionsPassword', 'settings.account.sessionsHeading'],
] as const
const sessionsPasswordAvailable = ref<boolean | null>(null)
let pendingControl = ''
function focusAccountField(): void {
  if (!pendingControl) return
  const control = document.getElementById(pendingControl)
  const panel = document.getElementById('prks-settings-panel-account')
  if (control && panel && document.activeElement === panel && settingsActiveCategory.value === 'account') {
    if (control.tabIndex < 0) control.tabIndex = -1
    control.focus()
    // A control disabled until a read ends refuses focus; it says so again once it unlocks.
    if (document.activeElement === control) pendingControl = ''
  }
}

interface SettingChoice {
  id: SettingsCategoryId
  section: string
  label: string
  field: string
  resolveTarget: () => HTMLElement | null
  options?: string[]
}

function searchKey(value: string): string {
  return value.trim() ? nameFilterKey(value) : ''
}

const matches = computed(() => {
  const query = searchKey(search.value)
  if (!query) return []
  const terms = query.split(' ')
  const choices = categories.value.flatMap(({ id, labelKey, icon }) => {
    const panel = document.getElementById('prks-settings-panel-' + id)
    const section = t(labelKey)
    const entries: SettingChoice[] = [{ id, section, label: section, resolveTarget: () => panel, field: '' }]
    if (id === 'account' && !panel?.querySelector('#prks-account-loopback')) {
      for (const [field, key, sectionKey] of accountFields) {
        if (field === 'prks-account-sessions-current' && sessionsPasswordAvailable.value === false) continue
        entries.push({ id, section: sectionKey ? t(sectionKey) : section, label: t(key), resolveTarget: () => panel, field })
      }
    }
    for (const node of panel?.querySelectorAll<HTMLElement>(
      '.prks-setting-row__label, label[for]:not([aria-hidden]), [id^="prks-settings-"][id$="-heading"]',
    ) ?? []) {
      if (node.id === 'prks-settings-language-heading') continue
      // A scope badge describes where a preference applies, not its name.
      const heading = node.cloneNode(true) as HTMLElement
      heading.querySelector('.prks-settings-scope')?.remove()
      const label = heading.textContent?.trim()
      if (!label || label === section) continue
      const control = node.getAttribute('for')
      if (entries.some((entry) => entry.field && entry.field === (control ?? node.id))) continue
      entries.push({ id, section, label, resolveTarget: () => control ? document.getElementById(control) : node, field: '' })
    }
    if (id === 'general') {
      const languageId = 'prks-settings-language'
      const language = document.getElementById(languageId)
      if (language) {
        const names = [
          t('settings.language.legend'), t('settings.language.label'),
          ...Array.from(language.querySelectorAll('button, option'), (choice) => choice.textContent ?? ''),
        ]
        entries.push({
          id, section, label: t('settings.language.label'), field: '', options: names,
          resolveTarget: () => {
            const picker = document.getElementById(languageId)
            return picker?.querySelector<HTMLElement>('[aria-pressed="true"]') ?? picker
          },
        })
      }
      if (panel) {
        entries.push({
          id, section, label: t('settings.general.appearance'), field: '',
          options: [
            t('settings.general.chooseTheme'),
            ...Array.from(panel.querySelectorAll('.prks-theme-picker button'), button => button.textContent ?? ''),
          ],
          resolveTarget: () => panel.querySelector<HTMLElement>('.prks-theme-picker [aria-pressed="true"]'),
        })
      }
    }
    return entries.map(result => ({ ...result, icon, category: section }))
  })
  return choices.flatMap(choice => {
    const name = searchKey(choice.label)
    const fields = [name, ...(choice.options ?? []).map(searchKey)]
    const rank = fields.some(text => keyIs(text, query)) ? 0 : fields.some(text => keyStarts(text, query)) ? 1
      : fields.some(text => keyHas(text, query)) ? 2 : 3
    if (rank === 3) {
      // A category can qualify a field, but searching for a category alone
      // should not return every control inside it.
      const context = searchKey(choice.category + ' ' + choice.section)
      if (!terms.some(term => fields.some(text => keyHas(text, term)))) return []
      if (!terms.every(term => keyHas(context, term) || fields.some(text => keyHas(text, term)))) return []
    }
    return [{ ...choice, rank }]
  }).sort((a, b) => a.rank - b.rank)
})

async function goTo(result: typeof matches.value[number]): Promise<void> {
  search.value = ''
  activateSettingsCategory(result.id)
  await nextTick()
  pendingControl = result.field
  // A choice can change or disappear while its search result stays open.
  const node = result.resolveTarget()
  if (!node?.isConnected) return
  const target = node.closest<HTMLButtonElement>('button[role="switch"]')
    ?? node.closest('.prks-setting-row')?.querySelector<HTMLElement>('button') ?? node
  if (target.tabIndex < 0) target.tabIndex = -1
  target.focus({ preventScroll: true })
  target.scrollIntoView?.({ block: 'nearest' })
  focusAccountField()
}

function onSearchKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
  const host = event.currentTarget
  if (!(host instanceof HTMLElement)) return
  const input = host.querySelector('input')
  if (event.key === 'Escape' && search.value) {
    event.preventDefault()
    event.stopPropagation()
    search.value = ''
    input?.focus()
    return
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('.prks-settings-results button'))
  if (!buttons.length) return
  const index = buttons.findIndex(button => button === event.target)
  if (index < 0 && event.target !== input) return
  event.preventDefault()
  if (event.key === 'ArrowUp' && index === 0) input?.focus()
  else if (event.key === 'ArrowUp') buttons[index < 0 ? buttons.length - 1 : index - 1]?.focus()
  else buttons[Math.min(index + 1, buttons.length - 1)]?.focus()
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
  <div class="prks-settings-search" @keydown="onSearchKeydown">
    <PrksNameFilter
      v-model="search"
      input-id="prks-settings-find"
      :label="t('settings.findSetting')"
      :placeholder="t('settings.findSetting')"
      @submit="matches[0] && goTo(matches[0])"
    />
    <p class="prks-settings-search__status" role="status">{{ search.trim() && !matches.length ? t('settings.noMatches') : '' }}</p>
    <div v-if="search.trim() && matches.length" ref="resultList" class="prks-settings-results">
      <PrksButton v-for="(result, i) in matches" :key="i" variant="ghost"
        :icon="result.icon" @click="goTo(result)">
        <span class="prks-settings-result__text">
          <span>{{ result.label }}</span>
          <span v-if="result.section !== result.label" class="prks-settings-result__section">{{ result.section }}</span>
        </span>
        <PrksIcon name="chevronRight" size="sm" />
      </PrksButton>
    </div>
  </div>
  <div class="prks-settings-workspace">
    <nav id="prks-settings-nav" class="prks-settings-nav" :aria-label="t('settings.categories')" @keydown="onNavKeydown">
      <div v-for="group in groups" :key="group.id" class="prks-settings-nav__group">
        <h4 :id="`prks-settings-group-${group.id}`" class="prks-settings-nav__heading">{{ t(group.labelKey) }}</h4>
        <div
          class="prks-settings-nav__tabs"
          role="tablist"
          :aria-orientation="settingsNavOrientation"
          :aria-labelledby="`prks-settings-group-${group.id}`"
        >
          <button
            v-for="category in group.items"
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
            <PrksIcon :name="category.icon" size="nav" />
            {{ t(category.labelKey) }}
          </button>
        </div>
      </div>
    </nav>
    <div id="prks-settings-content" class="prks-settings-content">
      <SettingsPanel category="general" :active="settingsActiveCategory === 'general'">
        <SettingsGeneral :owns="owns" />
      </SettingsPanel>
      <SettingsPanel category="account" :active="settingsActiveCategory === 'account'">
        <SettingsAccount
          @vue:updated="focusAccountField"
          @control-ready="focusAccountField"
          @sessions-password-available="sessionsPasswordAvailable = $event"
        />
      </SettingsPanel>
      <SettingsPanel category="members" :active="settingsActiveCategory === 'members'">
        <SettingsMembers />
      </SettingsPanel>
      <SettingsPanel category="reading" :active="settingsActiveCategory === 'reading'">
        <SettingsReading :owns="owns" />
      </SettingsPanel>
      <SettingsPanel category="export" :active="settingsActiveCategory === 'export'">
        <SettingsExport :owns="owns" />
      </SettingsPanel>
      <SettingsPanel category="players" :active="settingsActiveCategory === 'players'">
        <SettingsPlayers :owns="owns" />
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
        <SettingsDiagnostics :owns="owns" />
      </SettingsPanel>
      <SettingsPanel category="deployment" :active="settingsActiveCategory === 'deployment'">
        <SettingsDeployment />
      </SettingsPanel>
    </div>
  </div>
</template>
