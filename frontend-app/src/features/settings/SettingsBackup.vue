<script setup lang="ts">
import { NO_TEXT, t, type LiveText } from '../../i18n'
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import {
  backupPhaseLabel,
  backupSummaryRows,
  type BackupProgressEvent,
} from './backup-format'
import { RESTORE_CONFIRM_WORD, restoreSession, setRestoreHandler } from './restore-session'

const downloadBusy = ref(false)
const progressVisible = ref(false)
const progressPercent = ref(0)
const progressLabel = shallowRef<LiveText>(NO_TEXT)
const progressBusy = ref(false)
const downloadStatus = shallowRef<LiveText>(NO_TEXT)
const fileLabel = ref<string | null>(null)
/** Shared with the restore confirmation dialog, which ModalHost renders. */
const restoreBusy = computed(() => restoreSession.busy)
const restoreStatus = shallowRef<LiveText>(NO_TEXT)
const verified = ref(false)
const verifiedSummary = shallowRef<Record<string, unknown> | null>(null)
const summaryRows = computed(() => (verifiedSummary.value ? backupSummaryRows(verifiedSummary.value) : []))

let stagedToken = ''
let backupAbort: AbortController | null = null

function setBackupProgress(event: BackupProgressEvent): void {
  progressPercent.value = Math.max(0, Math.min(100, Number(event.percent) || 0))
  progressLabel.value = () => backupPhaseLabel(event)
  progressVisible.value = true
  progressBusy.value = event.phase !== 'ready'
}

function hideBackupProgress(): void {
  progressVisible.value = false
  progressBusy.value = false
  progressPercent.value = 0
  progressLabel.value = NO_TEXT
}

function hideVerified(): void {
  stagedToken = ''
  verified.value = false
  verifiedSummary.value = null
}

function setRestoreBusy(busy: boolean): void {
  restoreSession.busy = busy
}

function startBackupDownload(token: string, filename: string | undefined): void {
  const link = document.createElement('a')
  const query = new URLSearchParams({ token: String(token || '') })
  link.href = '/api/backups/download?' + query.toString()
  link.setAttribute('download', filename || '')
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
}

async function readBackupProgress(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<BackupProgressEvent | null> {
  const decoder = new TextDecoder()
  let buf = ''
  let last: BackupProgressEvent | null = null
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    const lines = buf.split('\n')
    buf = lines.pop() || ''
    for (const line of lines) {
      const raw = line.trim()
      if (!raw) continue
      let event: BackupProgressEvent
      try {
        event = JSON.parse(raw) as BackupProgressEvent
      } catch {
        continue
      }
      last = event
      setBackupProgress(event)
      if (event.phase === 'ready' && event.token) startBackupDownload(event.token, event.filename)
    }
  }
  if (buf.trim()) {
    try {
      last = JSON.parse(buf.trim()) as BackupProgressEvent
      setBackupProgress(last)
      if (last.phase === 'ready' && last.token) startBackupDownload(last.token, last.filename)
    } catch {
      /* ignore trailing fragment */
    }
  }
  return last
}

async function downloadBackup(): Promise<void> {
  if (backupAbort) return
  if (typeof window.prksStartBackupProgress !== 'function') {
    downloadStatus.value = () => t('settings.backup.unavailable')
    return
  }
  downloadBusy.value = true
  hideBackupProgress()
  setBackupProgress({ phase: 'snapshot', percent: 1 })
  downloadStatus.value = NO_TEXT
  backupAbort = new AbortController()
  try {
    const reader = await window.prksStartBackupProgress(backupAbort.signal)
    const last = await readBackupProgress(reader)
    if (!last || last.phase === 'cancelled') {
      downloadStatus.value = () => t('settings.backup.phase.cancelled')
      hideBackupProgress()
      return
    }
    if (last.phase === 'failed') {
      hideBackupProgress()
      downloadStatus.value = () => last.error || t('settings.backup.phase.failed')
      return
    }
    hideBackupProgress()
    const extra = Array.isArray(last.warnings) && last.warnings.length ? ` ${last.warnings.join(' ')}` : ''
    downloadStatus.value = () => t('settings.backup.phase.ready') + extra
  } catch (error) {
    const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : ''
    if (name === 'AbortError') {
      downloadStatus.value = () => t('settings.backup.phase.cancelled')
      hideBackupProgress()
    } else {
      const message = error instanceof Error ? error.message : ''
      downloadStatus.value = () => message || t('settings.backup.phase.failed')
    }
  } finally {
    backupAbort = null
    downloadBusy.value = false
  }
}

function cancelBackup(): void {
  if (!backupAbort) return
  backupAbort.abort()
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
    stagedToken = String(out.token || '')
    const summary = out.summary && typeof out.summary === 'object' ? out.summary : {}
    verifiedSummary.value = summary
    verified.value = true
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

/** The dialog starts blank on every opening and asks for the typed word. */
function openRestoreConfirm(): void {
  if (!stagedToken || restoreBusy.value) return
  window.openModal?.('prks-restore-confirm-modal')
}

function reportRestore(message: LiveText): void {
  restoreSession.confirmStatus = message
  restoreStatus.value = message
}

async function submitRestore(): Promise<void> {
  if (restoreSession.confirmText.trim() !== RESTORE_CONFIRM_WORD || !stagedToken || restoreBusy.value) return
  if (typeof window.prksRestoreBackup !== 'function') {
    reportRestore(() => t('settings.backup.unavailable'))
    return
  }
  setRestoreBusy(true)
  reportRestore(() => t('settings.backup.restoring'))
  try {
    const out = await window.prksRestoreBackup(stagedToken)
    stagedToken = ''
    const extra = Array.isArray(out.warnings) && out.warnings.length ? ` ${out.warnings.join(' ')}` : ''
    reportRestore(() => t('settings.backup.restored') + extra)
    window.location.reload()
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    reportRestore(() => message || t('settings.backup.restoreFailed'))
    setRestoreBusy(false)
  }
}

onMounted(() => {
  setRestoreHandler(submitRestore)
})

onBeforeUnmount(() => {
  setRestoreHandler(null)
})
</script>

<template>
  <h4 class="prks-settings-panel__title">{{ t('settings.backup.title') }}</h4>
  <section class="prks-settings-section" aria-labelledby="prks-settings-backup-create-heading">
    <PrksSectionHeader id="prks-settings-backup-create-heading">{{ t('settings.backup.createHeading') }}</PrksSectionHeader>
    <p class="prks-settings-hint">{{ t('settings.backup.createHint') }}</p>
    <div class="prks-backup-restore-row">
      <PrksButton id="prks-backup-download-btn" :disabled="downloadBusy" @click="downloadBackup">{{ t('settings.backup.download') }}</PrksButton>
      <PrksButton id="prks-backup-cancel-btn" :class="{ hidden: !downloadBusy }" :disabled="!downloadBusy" @click="cancelBackup">{{ t('settings.backup.stop') }}</PrksButton>
    </div>
    <div id="prks-backup-progress" class="prks-backup-progress" :class="{ hidden: !progressVisible }" :aria-busy="progressBusy ? 'true' : 'false'">
      <progress id="prks-backup-progress-bar" max="100" :value="progressPercent"></progress>
      <p id="prks-backup-progress-label" class="prks-settings-hint">{{ progressLabel() }}</p>
    </div>
    <p id="prks-backup-download-status" class="prks-settings-hint" aria-live="polite">{{ downloadStatus() }}</p>
  </section>
  <section class="prks-settings-section prks-settings-section--sep" aria-labelledby="prks-settings-backup-restore-heading">
    <PrksSectionHeader id="prks-settings-backup-restore-heading">{{ t('settings.backup.restoreHeading') }}</PrksSectionHeader>
    <p class="prks-settings-hint">{{ t('settings.backup.restoreHint') }}</p>
    <div class="prks-backup-restore-row">
      <input
        id="prks-backup-file-input"
        class="prks-backup-file-input"
        type="file"
        accept=".prks-backup,application/octet-stream,application/zip"
        :aria-label="t('settings.backup.fileLabel')"
        :disabled="restoreBusy"
        @change="onFileChange"
      >
      <PrksButton id="prks-backup-choose-btn" :disabled="restoreBusy" @click="chooseFile">{{ t('settings.backup.choose') }}</PrksButton>
      <span id="prks-backup-file-label" class="prks-settings-hint">{{ fileLabel ?? t('settings.backup.noFile') }}</span>
    </div>
    <PrksButton id="prks-backup-verify-btn" :disabled="restoreBusy" @click="verifyBackup">{{ t('settings.backup.verify') }}</PrksButton>
    <p id="prks-backup-restore-status" class="prks-settings-hint" aria-live="polite">{{ restoreStatus() }}</p>
    <div id="prks-backup-verified-panel" class="prks-backup-verified-panel" :class="{ hidden: !verified }">
      <p class="prks-backup-verified-title">{{ t('settings.backup.verified') }}</p>
      <ul id="prks-backup-summary" class="prks-backup-summary">
        <li v-for="row in summaryRows" :key="row.label">{{ t('settings.backup.summaryRow', { label: row.label, value: row.value }) }}</li>
      </ul>
      <PrksButton id="prks-backup-restore-btn" :disabled="restoreBusy" @click="openRestoreConfirm">{{ t('settings.restore.submit') }}</PrksButton>
    </div>
  </section>
</template>
