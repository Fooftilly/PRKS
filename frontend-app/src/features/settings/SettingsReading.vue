<script setup lang="ts">
import { t } from '../../i18n'
import I18nText from '../../i18n/I18nText'
import { ref } from 'vue'
import SettingsSwitch from './SettingsSwitch.vue'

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
  <div class="prks-setting-row">
    <div class="prks-setting-row__text">
      <span id="prks-lbl-force-mobile" class="prks-setting-row__label">{{ t('settings.reading.forceMobile') }}</span>
      <p id="prks-hint-force-mobile" class="prks-settings-hint prks-setting-row__hint">{{ t('settings.reading.forceMobileHint') }}</p>
    </div>
    <SettingsSwitch
      id="prks-setting-force-mobile"
      :on="forceMobile"
      labelled-by="prks-lbl-force-mobile"
      described-by="prks-hint-force-mobile"
      @click="toggleForceMobile"
    />
  </div>
  <div class="prks-setting-row">
    <div class="prks-setting-row__text">
      <span id="prks-lbl-mobile-work-notes" class="prks-setting-row__label">{{ t('settings.reading.notesBeside') }}</span>
      <I18nText id="prks-hint-mobile-work-notes" tag="p" class="prks-settings-hint prks-setting-row__hint" keypath="settings.reading.notesBesideHint">
        <template #setting><strong>{{ t('settings.reading.forceMobile') }}</strong></template>
      </I18nText>
    </div>
    <SettingsSwitch
      id="prks-setting-mobile-work-notes-right"
      :on="notesBeside"
      labelled-by="prks-lbl-mobile-work-notes"
      described-by="prks-hint-mobile-work-notes"
      @click="toggleNotesBeside"
    />
  </div>
  <div class="prks-setting-row">
    <div class="prks-setting-row__text">
      <span id="prks-lbl-pdf-remember" class="prks-setting-row__label">{{ t('settings.reading.rememberPage') }}</span>
      <p id="prks-hint-pdf-remember-page" class="prks-settings-hint prks-setting-row__hint">{{ t('settings.reading.rememberPageHint') }}</p>
    </div>
    <SettingsSwitch
      id="prks-setting-pdf-remember-page"
      :on="rememberPage"
      labelled-by="prks-lbl-pdf-remember"
      described-by="prks-hint-pdf-remember-page"
      @click="toggleRememberPage"
    />
  </div>
</template>
