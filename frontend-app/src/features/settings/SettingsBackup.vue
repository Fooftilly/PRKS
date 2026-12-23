<script setup lang="ts">
import { NO_TEXT, t, type LiveText } from '../../i18n'
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import PrksIcon from '../../components/PrksIcon.vue'
import PrksButton from '../../components/PrksButton.vue'
import PrksSectionHeader from '../../components/PrksSectionHeader.vue'
import {
  backupPhaseLabel,
  backupSummaryRows,
  type BackupProgressEvent,
} from './backup-format'
import { getLibraryRole } from '../../api/account'
import { ensureSteppedUp, stepUpFailure, stepUpRequest, withStepUp } from '../../api/passkeys'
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

function setStagedToken(token: string): void {
  stagedToken = token
  restoreSession.staged = token !== ''
}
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
  setStagedToken('')
  verified.value = false
  verifiedSummary.value = null
}

function setRestoreBusy(busy: boolean): void {
  restoreSession.busy = busy
}

// Restore refusals after which the server no longer holds the staged upload.
const LOST_UPLOAD = new Set<string>(['staged_lost', 'unknown_token'])

// The download link is a plain GET that cannot be sent again, so a step-up must still hold when it
// leaves. One at the click covers a backup that takes up to four minutes; a longer one asks again.
const STEP_UP_AT_CLICK_SECONDS = 240
const STEP_UP_AT_LINK_SECONDS = 10

/** Step up unless enough of the last step-up is left; Stop pressed meanwhile ends the backup. */
async function steppedUp(seconds: number, signal: AbortSignal): Promise<void> {
  await ensureSteppedUp(seconds, signal)
  signal.throwIfAborted()
}

async function startBackupDownload(token: string, filename: string | undefined, signal: AbortSignal): Promise<void> {
  await steppedUp(STEP_UP_AT_LINK_SECONDS, signal)
  const link = document.createElement('a')
  const query = new URLSearchParams({ token: String(token || '') })
  link.href = '/api/backups/download?' + query.toString()
  link.setAttribute('download', filename || '')
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
}

/** "Download starting" shows only once the link may leave: after any step-up it needs. */
async function showBackupEvent(event: BackupProgressEvent, signal: AbortSignal): Promise<void> {
  if (event.phase === 'ready' && event.token) await startBackupDownload(event.token, event.filename, signal)
  setBackupProgress(event)
}

async function readBackupProgress(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<BackupProgressEvent | null> {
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
      await showBackupEvent(event, signal)
    }
  }
  if (buf.trim()) {
    let tail: BackupProgressEvent | null = null
    try {
      tail = JSON.parse(buf.trim()) as BackupProgressEvent
    } catch {
      /* ignore trailing fragment */
    }
    if (tail) {
      last = tail
      await showBackupEvent(tail, signal)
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
  const abort = new AbortController()
  backupAbort = abort
  try {
    // Only an owner may back up; nobody else is asked for a passkey that cannot grant it.
    if (await stepUpRequest(() => getLibraryRole(abort.signal)) !== 'owner') {
      downloadStatus.value = () => t('settings.backup.ownerOnly')
      backupAbort = null
      downloadBusy.value = false
      return
    }
    await steppedUp(STEP_UP_AT_CLICK_SECONDS, abort.signal)
  } catch (error) {
    const cancelled = abort.signal.aborted
    downloadStatus.value = () => cancelled
      ? t('settings.backup.phase.cancelled')
      : stepUpFailure(error) || t('settings.backup.phase.failed')
    backupAbort = null
    downloadBusy.value = false
    return
  }
  hideBackupProgress()
  setBackupProgress({ phase: 'snapshot', percent: 1 })
  downloadStatus.value = NO_TEXT
  try {
    const reader = await window.prksStartBackupProgress(abort.signal)
    const last = await readBackupProgress(reader, abort.signal)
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
      hideBackupProgress()
      const refused = stepUpFailure(error)
      const message = error instanceof Error ? error.message : ''
      downloadStatus.value = () => refused || message || t('settings.backup.phase.failed')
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
    setStagedToken(out.token)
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
    const restore = window.prksRestoreBackup
    const token = stagedToken
    const out = await withStepUp(() => restore(token))
    setStagedToken('')
    const extra = Array.isArray(out.warnings) && out.warnings.length ? ` ${out.warnings.join(' ')}` : ''
    reportRestore(() => t('settings.backup.restored') + extra)
    window.location.reload()
  } catch (error) {
    const refused = stepUpFailure(error)
    const message = error instanceof Error ? error.message : ''
    const reason = (error as { reason?: unknown } | null)?.reason
    if (typeof reason === 'string' && LOST_UPLOAD.has(reason)) hideVerified()
    reportRestore(() => refused || message || t('settings.backup.restoreFailed'))
    setRestoreBusy(false)
  }
}

onMounted(() => {
  setRestoreHandler(submitRestore)
})

onBeforeUnmount(() => {
  setRestoreHandler(null)
  restoreSession.staged = false
})
</script>

<template>
  <h4 class="prks-settings-panel__title">{{ t('settings.backup.title') }}</h4>
  <section class="prks-settings-section" aria-labelledby="prks-settings-backup-create-heading">
    <PrksSectionHeader id="prks-settings-backup-create-heading">{{ t('settings.backup.createHeading') }}</PrksSectionHeader>
    <p class="prks-settings-hint">{{ t('settings.backup.createHint') }}</p>
    <div class="prks-backup-restore-row">
      <PrksButton id="prks-backup-download-btn" icon="download" :busy="downloadBusy" @click="downloadBackup">{{ t('settings.backup.download') }}</PrksButton>
      <PrksButton id="prks-backup-cancel-btn" icon="square" :class="{ hidden: !downloadBusy }" :disabled="!downloadBusy" @click="cancelBackup">{{ t('settings.backup.stop') }}</PrksButton>
    </div>
    <div id="prks-backup-progress" class="prks-backup-progress" :class="{ hidden: !progressVisible }" :aria-busy="progressBusy ? 'true' : 'false'">
      <progress id="prks-backup-progress-bar" aria-labelledby="prks-backup-progress-label" max="100" :value="progressPercent"></progress>
      <p id="prks-backup-progress-label" class="prks-settings-hint">{{ progressLabel() }}</p>
    </div>
    <p id="prks-backup-download-status" class="prks-settings-hint" aria-live="polite">{{ downloadStatus() }}</p>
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
      <PrksButton id="prks-backup-restore-btn" icon="history" :disabled="restoreBusy" @click="openRestoreConfirm">{{ t('settings.restore.submit') }}</PrksButton>
    </div>
  </section>
</template>
