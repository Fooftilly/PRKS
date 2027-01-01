<script setup lang="ts">
import { t } from '../../i18n'
import PrksButton from '../../components/PrksButton.vue'
import { backupDownload, startBackupDownload, stopBackupDownload } from './backup-download'

/** The Download backup control with its progress, in the Backup panel and in the restore dialog. */
defineProps<{ idPrefix: string; label: string; withoutRecordings?: boolean }>()
</script>

<template>
  <div class="prks-backup-restore-row">
    <PrksButton :id="`${idPrefix}-download-btn`" icon="download" :busy="backupDownload.busy" @click="startBackupDownload(withoutRecordings)">{{ label }}</PrksButton>
    <PrksButton v-if="backupDownload.busy" :id="`${idPrefix}-cancel-btn`" icon="square" @click="stopBackupDownload">{{ t('settings.backup.stop') }}</PrksButton>
  </div>
  <div v-if="backupDownload.progress" :id="`${idPrefix}-progress`" class="prks-backup-progress" aria-busy="true">
    <progress :aria-labelledby="`${idPrefix}-progress-label`" max="100" :value="backupDownload.progress.percent"></progress>
    <p :id="`${idPrefix}-progress-label`" class="prks-settings-hint">{{ backupDownload.progress.label() }}</p>
  </div>
  <p :id="`${idPrefix}-download-status`" class="prks-settings-hint" aria-live="polite">{{ backupDownload.status() }}</p>
</template>
