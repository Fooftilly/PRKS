<script setup lang="ts">
import { nextTick, onMounted } from 'vue'
import { t } from '../../i18n'
import ModalDialog from '../../modal/ModalDialog.vue'
import BringBackForm from './BringBackForm.vue'
import RestoreConfirmForm from './RestoreConfirmForm.vue'
import { showRestoreResult } from './restore-result'

// ModalHost, which shows the message, mounts right after its dialogs.
onMounted(() => void nextTick(showRestoreResult))
</script>

<template>
  <!--
    Settings' own dialogs, rendered inside ModalHost (#1036). Opening one
    hides the classic Settings shell, as openModal does for every dialog.
  -->
  <ModalDialog id="prks-restore-confirm-modal" :title="t('settings.restore.dialogTitle')">
    <RestoreConfirmForm />
  </ModalDialog>
  <ModalDialog id="prks-bring-back-modal" :title="t('settings.bringBack.dialogTitle')" body-class="modal-body--scroll" fit-viewport>
    <BringBackForm />
  </ModalDialog>
</template>
