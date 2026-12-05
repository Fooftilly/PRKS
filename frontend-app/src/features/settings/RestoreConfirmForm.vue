<script setup lang="ts">
import { t } from '../../i18n'
import { computed } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import { useDialogLifecycle } from '../../modal/dialogs'
import { focusField } from '../create-forms/keyboard'
import { RESTORE_CONFIRM_WORD, confirmReady, requestRestore, resetRestoreConfirm, restoreSession } from './restore-session'

/**
 * Body of the "Replace library?" dialog (#1036). Typing RESTORE enables the
 * restore; the Backup panel runs it and reports here and in its own status.
 */
const ready = computed(() => confirmReady())

function onSubmit(): void {
  void requestRestore()
}

useDialogLifecycle({
  opened: resetRestoreConfirm,
  focusInitial: () => focusField('prks-restore-confirm-input'),
})
</script>

<template>
  <p class="prks-settings-hint">{{ t('settings.restore.replaces') }}</p>
  <p class="prks-settings-hint">{{ t('settings.restore.backupFirst') }}</p>
  <label for="prks-restore-confirm-input" class="prks-settings-section__title">{{ t('settings.restore.typeToConfirm', { word: RESTORE_CONFIRM_WORD }) }}</label>
  <input
    id="prks-restore-confirm-input"
    v-model="restoreSession.confirmText"
    type="text"
    class="prks-settings-text-input"
    autocomplete="off"
    spellcheck="false"
    :placeholder="RESTORE_CONFIRM_WORD"
    :disabled="restoreSession.busy"
  >
  <p id="prks-restore-confirm-status" class="prks-settings-hint" aria-live="polite">{{ restoreSession.confirmStatus() }}</p>
  <PrksButton id="prks-restore-confirm-submit" :disabled="!ready" @click="onSubmit">{{ t('settings.restore.submit') }}</PrksButton>
</template>
