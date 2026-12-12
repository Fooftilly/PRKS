<script setup lang="ts">
import { t, type PlainMessageKey } from '../../i18n'
import { onBeforeUnmount, onMounted, ref } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import SettingsSwitch from './SettingsSwitch.vue'
import LanguagePicker from './LanguagePicker.vue'

const THEMES = [
  { id: 'system', icon: 'monitor', label: 'settings.general.theme.system', title: 'settings.general.theme.systemTitle', aria: 'settings.general.theme.systemAria' },
  { id: 'light', icon: 'sun', label: 'settings.general.theme.light', title: 'settings.general.theme.lightTitle', aria: 'settings.general.theme.lightTitle' },
  { id: 'dark', icon: 'moon', label: 'settings.general.theme.dark', title: 'settings.general.theme.darkTitle', aria: 'settings.general.theme.darkTitle' },
] as const satisfies readonly { id: string, icon: string, label: PlainMessageKey, title: PlainMessageKey, aria: PlainMessageKey }[]

const theme = ref(window.prksReadStoredTheme?.() ?? 'system')
const hints = ref(window.prksGetHintsEnabled?.() ?? true)
const author = ref(typeof window.__prksAnnotationAuthor === 'string' ? window.__prksAnnotationAuthor : '')
let authorDirty = false
let authorTimer = 0

function commitTheme(next: string): void {
  theme.value = next
  window.prksCommitTheme?.(next)
}

function toggleHints(): void {
  hints.value = !hints.value
  window.prksSetHintsEnabled?.(hints.value)
  window.prksApplyHintsPreferenceToDocument?.()
  window.prksCloseHintPopover?.()
}

function onAuthorInput(event: Event): void {
  const el = event.target
  if (!(el instanceof HTMLInputElement)) return
  author.value = el.value
  persistAuthor()
}

function persistAuthor(): void {
  authorDirty = true
  const trimmed = author.value.trim()
  window.prksSetAnnotationAuthorCache?.(trimmed)
  window.clearTimeout(authorTimer)
  authorTimer = window.setTimeout(() => {
    void window.prksPatchAppSettings?.({ annotation_author: trimmed }).catch((error: unknown) => {
      console.warn(error)
    })
  }, 450)
}

onMounted(async () => {
  try {
    await window.prksLoadAppSettings?.()
  } catch {
    /* The field stays editable. The next change retries the patch. */
  }
  if (authorDirty) return
  author.value = typeof window.__prksAnnotationAuthor === 'string' ? window.__prksAnnotationAuthor : ''
})

onBeforeUnmount(() => {
  window.clearTimeout(authorTimer)
})
</script>

<template>
  <h4 class="prks-settings-panel__title">{{ t('settings.general.title') }}</h4>
  <fieldset class="prks-theme-picker">
    <legend class="prks-theme-picker__legend">
      {{ t('settings.general.appearance') }} <span class="prks-settings-scope">{{ t('settings.scope.thisDevice') }}</span>
    </legend>
    <div class="prks-settings-options prks-segmented prks-segmented--normal" role="group" :aria-label="t('settings.general.chooseTheme')">
      <button
        v-for="option in THEMES"
        :key="option.id"
        type="button"
        class="prks-segmented__btn"
        :data-prks-theme="option.id"
        :title="t(option.title)"
        :aria-label="t(option.aria)"
        :aria-pressed="theme === option.id ? 'true' : 'false'"
        @click="commitTheme(option.id)"
      >
        <PrksIcon class="prks-theme-option__icon" :name="option.icon" size="nav" />
        <span>{{ t(option.label) }}</span>
      </button>
    </div>
  </fieldset>
  <LanguagePicker />
  <section class="prks-settings-section" aria-labelledby="prks-settings-author-heading">
    <PrksSectionHeader id="prks-settings-author-heading">
      {{ t('settings.general.author.heading') }} <span class="prks-settings-scope">{{ t('settings.scope.libraryWide') }}</span>
    </PrksSectionHeader>
    <label for="annotation-author-input" class="prks-sr-only">{{ t('settings.general.author.label') }}</label>
    <input
      id="annotation-author-input"
      :value="author"
      type="text"
      class="prks-settings-text-input"
      autocomplete="name"
      :placeholder="t('settings.general.author.label')"
      @input="onAuthorInput"
      @change="onAuthorInput"
    >
    <p class="prks-settings-hint">{{ t('settings.general.author.hint') }}</p>
  </section>
  <section class="prks-settings-section" aria-labelledby="prks-settings-help-heading">
    <PrksSectionHeader id="prks-settings-help-heading">
      {{ t('settings.general.help.heading') }} <span class="prks-settings-scope">{{ t('settings.scope.thisDevice') }}</span>
    </PrksSectionHeader>
    <div class="prks-setting-row">
      <div class="prks-setting-row__text">
        <span id="prks-lbl-ui-hints" class="prks-setting-row__label">{{ t('settings.general.help.hints') }}</span>
      </div>
      <SettingsSwitch id="prks-setting-ui-hints" :on="hints" labelled-by="prks-lbl-ui-hints" @click="toggleHints" />
    </div>
  </section>
</template>
