<script setup lang="ts">
import { NO_TEXT, t, type LiveText } from '../../i18n'
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useQuery } from '@tanstack/vue-query'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import { getBackupOverview, isOwnerOnly } from '../../api/backups'
import { stepUpFailure, withStepUp } from '../../api/passkeys'
import { prksQueryKeys } from '../../query/keys'
import BackupDownload from './BackupDownload.vue'
import LeftOutFiles from './LeftOutFiles.vue'
import SettingsSwitch from './SettingsSwitch.vue'
import { backupDownload, backupsMade } from './backup-download'
import { backupSummaryRows, formatBackupCreated } from './backup-format'
import { formatStorageBytes } from './storage-labels'
import { settingsActiveCategory, settingsOpenCount } from './navigation'
import { keepRestoreResult } from './restore-result'
import { RESTORE_CONFIRM_WORD, restoreSession, setRestoreHandler } from './restore-session'

/** When and by whom the last backup was made. */
const overview = useQuery({
  queryKey: prksQueryKeys.backups.overview(),
  // Read only when the owner opens this category, never at Settings start.
  enabled: computed(() => settingsActiveCategory.value === 'backup'),
  staleTime: 0,
  retry: false,
  queryFn: ({ signal }) => getBackupOverview(signal),
})
watch([settingsOpenCount, backupsMade], () => {
  if (settingsActiveCategory.value === 'backup') void overview.refetch()
})
const lastBackup = computed(() => {
  if (overview.error.value) {
    return t(isOwnerOnly(overview.error.value) ? 'settings.backup.ownerOnly' : 'settings.backup.overviewFailed')
  }
  if (!overview.data.value) return ''
  const last = overview.data.value.last_backup
  if (!last) return t('settings.backup.lastNone')
  const time = formatBackupCreated(last.created_at)
  const made = last.created_by ? t('settings.backup.lastBy', { time, name: last.created_by }) : t('settings.backup.last', { time })
  return last.left_out_files ? `${made} ${t('settings.backup.lastWithout', { count: last.left_out_files })}` : made
})
/** What a backup can leave out. A library without recordings has no choice to make. */
const recordings = computed(() => {
  const found = overview.error.value ? undefined : overview.data.value?.recordings
  return found?.files ? found : null
})
const leaveOut = ref(false)
const fileLabel = ref<string | null>(null)
/** Shared with the restore confirmation dialog, which ModalHost renders. */
const restoreBusy = computed(() => restoreSession.busy)
const restoreStatus = shallowRef<LiveText>(NO_TEXT)
const verified = computed(() => restoreSession.token !== '')
const summaryRows = computed(() => (restoreSession.backup ? backupSummaryRows(restoreSession.backup) : []))

function hideVerified(): void {
  restoreSession.token = ''
  restoreSession.backup = null
}

function setRestoreBusy(busy: boolean): void {
  restoreSession.busy = busy
}

// Restore refusals after which the server no longer holds the staged upload.
const LOST_UPLOAD = new Set<string>(['staged_lost', 'unknown_token'])

function clearSelection(): void {
  if (restoreBusy.value) return
  const input = document.getElementById('prks-backup-file-input')
  if (input instanceof HTMLInputElement) input.value = ''
  hideVerified()
  fileLabel.value = null
  restoreStatus.value = NO_TEXT
  document.getElementById('prks-backup-choose-btn')?.focus()
}

function onFileChange(event: Event): void {
  hideVerified()
  const input = event.target
  const file = input instanceof HTMLInputElement ? input.files?.[0] : undefined
  fileLabel.value = file ? file.name : null
  restoreStatus.value = NO_TEXT
}

function chooseFile(): void {
  if (restoreBusy.value) return
  const input = document.getElementById('prks-backup-file-input')
  if (input instanceof HTMLInputElement) input.click()
}

async function verifyBackup(): Promise<void> {
  if (restoreBusy.value) return
  const input = document.getElementById('prks-backup-file-input')
  const file = input instanceof HTMLInputElement ? input.files?.[0] : undefined
  if (!file) {
    restoreStatus.value = () => t('settings.backup.chooseFirst')
    return
  }
  if (typeof window.prksStageBackup !== 'function') {
    restoreStatus.value = () => t('settings.backup.unavailable')
    return
  }
  setRestoreBusy(true)
  hideVerified()
  restoreStatus.value = () => t('settings.backup.verifying')
  try {
    const out = await window.prksStageBackup(file)
    if (!out.token) {
      restoreStatus.value = () => t('settings.backup.notVerified')
      return
    }
    restoreSession.token = out.token
    restoreSession.backup = out.summary && typeof out.summary === 'object' ? out.summary : {}
    const warnings = Array.isArray(out.warnings) ? out.warnings : []
    restoreStatus.value = () => warnings.length
      ? t('settings.backup.verifiedWithWarnings', { warnings: warnings.join(' ') })
      : t('settings.backup.verified')
  } catch (error) {
    hideVerified()
    const message = error instanceof Error ? error.message : ''
    restoreStatus.value = () => message || t('settings.backup.notVerified')
  } finally {
    setRestoreBusy(false)
  }
}

function openBringBack(): void {
  if (!restoreSession.token || restoreBusy.value) return
  window.openModal?.('prks-bring-back-modal')
}

/** The dialog starts blank on every opening and asks for the typed word. */
function openRestoreConfirm(): void {
  if (!restoreSession.token || restoreBusy.value) return
  window.openModal?.('prks-restore-confirm-modal')
}

function reportRestore(message: LiveText): void {
  restoreSession.confirmStatus = message
  restoreStatus.value = message
}

async function submitRestore(): Promise<void> {
  if (restoreSession.confirmText.trim() !== RESTORE_CONFIRM_WORD || !restoreSession.token || restoreBusy.value) return
  if (typeof window.prksRestoreBackup !== 'function') {
    reportRestore(() => t('settings.backup.unavailable'))
    return
  }
  setRestoreBusy(true)
  reportRestore(() => t('settings.backup.restoring'))
  try {
    const restore = window.prksRestoreBackup
    const token = restoreSession.token
    const out = await withStepUp(() => restore(token))
    restoreSession.token = ''
    const extra = Array.isArray(out.warnings) && out.warnings.length ? ` ${out.warnings.join(' ')}` : ''
    reportRestore(() => t('settings.backup.restored') + extra)
    keepRestoreResult({ ...restoreSession.backup, files_left_out: out.files_left_out })
    window.location.reload()
  } catch (error) {
    const refused = stepUpFailure(error)
    const message = error instanceof Error ? error.message : ''
    const { reason, unconfirmed } = (error ?? {}) as { reason?: unknown; unconfirmed?: unknown }
    if (typeof reason === 'string' && LOST_UPLOAD.has(reason)) hideVerified()
    reportRestore(() => {
      if (unconfirmed) return t('settings.restore.unconfirmed')
      return refused ? `${refused} ${t('settings.restore.unchanged')}` : message || t('settings.backup.restoreFailed')
    })
    setRestoreBusy(false)
  }
}

onMounted(() => {
  setRestoreHandler(submitRestore)
})

onBeforeUnmount(() => {
  setRestoreHandler(null)
  restoreSession.token = ''
})
</script>

<template>
  <h4 class="prks-settings-panel__title">{{ t('settings.backup.title') }}</h4>
  <section class="prks-settings-section" aria-labelledby="prks-settings-backup-create-heading">
    <PrksSectionHeader id="prks-settings-backup-create-heading">{{ t('settings.backup.createHeading') }}</PrksSectionHeader>
    <p class="prks-settings-hint">{{ t('settings.backup.createHint') }}</p>
    <p v-if="lastBackup" id="prks-backup-last" class="prks-settings-hint">{{ lastBackup }}</p>
    <SettingsSwitch
      v-if="recordings"
      id="prks-backup-without-recordings"
      :on="leaveOut"
      :label="t('settings.backup.withoutRecordings')"
      labelled-by="prks-backup-without-recordings-label"
      described-by="prks-backup-without-recordings-hint"
      :disabled="backupDownload.busy"
      @click="leaveOut = !leaveOut"
    >{{ t('settings.backup.withoutRecordingsHint', { count: recordings.files, size: formatStorageBytes(recordings.bytes) }) }}</SettingsSwitch>
    <BackupDownload id-prefix="prks-backup" :label="t('settings.backup.download')" :without-recordings="!!recordings && leaveOut" />
  </section>
  <section class="prks-settings-section" aria-labelledby="prks-settings-backup-restore-heading">
    <PrksSectionHeader id="prks-settings-backup-restore-heading">{{ t('settings.backup.restoreHeading') }}</PrksSectionHeader>
    <p class="prks-settings-hint">{{ t('settings.backup.restoreHint') }}</p>
    <div class="prks-backup-restore-row">
      <input
        id="prks-backup-file-input"
        class="prks-backup-file-input"
        type="file"
        tabindex="-1"
        accept=".prks-backup,application/octet-stream,application/zip"
        :aria-label="t('settings.backup.fileLabel')"
        :disabled="restoreBusy"
        @change="onFileChange"
      >
      <PrksButton id="prks-backup-choose-btn" icon="folder-open" :disabled="restoreBusy"
        aria-describedby="prks-backup-file-label" @click="chooseFile">{{ t('settings.backup.choose') }}</PrksButton>
      <PrksButton id="prks-backup-verify-btn" icon="shield-check" :disabled="!fileLabel || restoreBusy"
        :aria-busy="restoreBusy && !verified ? 'true' : undefined"
        aria-describedby="prks-backup-file-label" @click="verifyBackup">{{ t('settings.backup.verify') }}</PrksButton>
    </div>
    <div class="prks-backup-selection" :class="{ 'has-file': fileLabel }">
      <PrksIcon v-if="fileLabel" name="file" size="nav" />
      <span id="prks-backup-file-label" aria-live="polite">{{ fileLabel ?? t('settings.backup.noFile') }}</span>
      <PrksButton v-if="fileLabel" id="prks-backup-clear-btn" icon="x" variant="ghost" :disabled="restoreBusy"
        :compact-label="t('settings.backup.clearFile')" @click="clearSelection" />
    </div>
    <p id="prks-backup-restore-status" class="prks-settings-hint" aria-live="polite">{{ restoreStatus() }}</p>
    <div id="prks-backup-verified-panel" class="prks-backup-verified-panel" :class="{ hidden: !verified }">
      <ul id="prks-backup-summary" role="list" class="prks-backup-summary">
        <li v-for="row in summaryRows" :key="row.label">{{ t('settings.backup.summaryRow', { label: row.label, value: row.value }) }}</li>
      </ul>
      <LeftOutFiles :backup="restoreSession.backup" />
      <p class="prks-settings-hint">{{ t('settings.bringBack.openHint') }}</p>
      <div class="prks-backup-restore-row">
        <PrksButton id="prks-backup-open-btn" icon="search" :disabled="restoreBusy" @click="openBringBack">{{ t('settings.bringBack.open') }}</PrksButton>
        <PrksButton id="prks-backup-restore-btn" icon="history" :disabled="restoreBusy" @click="openRestoreConfirm">{{ t('settings.restore.submit') }}</PrksButton>
      </div>
    </div>
  </section>
</template>
