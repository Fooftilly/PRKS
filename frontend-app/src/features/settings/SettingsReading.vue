<script setup lang="ts">
import { t } from '../../i18n'
import I18nText from '../../i18n/I18nText'
import { ref } from 'vue'
import HighlightMeanings from './HighlightMeanings.vue'
import SettingsDictionaries from './SettingsDictionaries.vue'
import NoteTemplateSettings from '../note-templates/NoteTemplateSettings.vue'
import SettingsSwitch from './SettingsSwitch.vue'

withDefaults(defineProps<{ owns?: boolean }>(), { owns: true })

const forceMobile = ref(window.prksGetForceMobileEnabled?.() ?? false)
const notesBeside = ref(window.prksGetMobileWorkNotesRightEnabled?.() ?? false)
const rememberPage = ref(window.prksGetPdfRememberLastPageEnabled?.() ?? true)

function toggleForceMobile(): void {
  forceMobile.value = !forceMobile.value
  window.prksApplyForceMobileEnabled?.(forceMobile.value)
}

function toggleNotesBeside(): void {
  notesBeside.value = !notesBeside.value
  window.prksSetMobileWorkNotesRightEnabled?.(notesBeside.value)
  window.prksSyncWorkNotesMobileSideClass?.()
}

function toggleRememberPage(): void {
  rememberPage.value = !rememberPage.value
  window.prksSetPdfRememberLastPageEnabled?.(rememberPage.value)
}
</script>

<template>
  <h4 class="prks-settings-panel__title">{{ t('settings.reading.title') }}</h4>
  <p class="prks-settings-hint">{{ t('settings.reading.storedHere') }}</p>
  <SettingsSwitch
    id="prks-setting-force-mobile"
    icon="smartphone"
    :on="forceMobile"
    :label="t('settings.reading.forceMobile')"
    labelled-by="prks-lbl-force-mobile"
    described-by="prks-hint-force-mobile"
    @click="toggleForceMobile"
  >{{ t('settings.reading.forceMobileHint') }}</SettingsSwitch>
  <SettingsSwitch
    id="prks-setting-mobile-work-notes-right"
    icon="columns-2"
    :on="notesBeside"
    :label="t('settings.reading.notesBeside')"
    labelled-by="prks-lbl-mobile-work-notes"
    described-by="prks-hint-mobile-work-notes"
    @click="toggleNotesBeside"
  >
    <I18nText keypath="settings.reading.notesBesideHint">
      <template #setting><strong>{{ t('settings.reading.forceMobile') }}</strong></template>
    </I18nText>
  </SettingsSwitch>
  <SettingsSwitch
    id="prks-setting-pdf-remember-page"
    icon="bookmark"
    :on="rememberPage"
    :label="t('settings.reading.rememberPage')"
    labelled-by="prks-lbl-pdf-remember"
    described-by="prks-hint-pdf-remember-page"
    @click="toggleRememberPage"
  >{{ t('settings.reading.rememberPageHint') }}</SettingsSwitch>
  <HighlightMeanings :owns="owns" />
  <SettingsDictionaries :owns="owns" />
  <NoteTemplateSettings />
</template>
