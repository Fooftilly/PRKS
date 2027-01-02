import { reactive, ref } from 'vue'
import { NO_TEXT, t, type LiveText } from '../../i18n'
import { getLibraryRole } from '../../api/account'
import { ensureSteppedUp, stepUpFailure, stepUpRequest } from '../../api/passkeys'
import { backupPhaseLabel, type BackupProgressEvent } from './backup-format'

/**
 * One backup download. The Backup panel and the "Replace library?" dialog
 * both offer it (BackupDownload.vue), so its state is shared: a backup
 * started in one shows in the other.
 */
export const backupDownload = reactive({
  busy: false,
  progress: null as { percent: number; label: LiveText } | null,
  status: NO_TEXT as LiveText,
})

/** Counts the backups this page made, so a reader of the last backup can read again. */
export const backupsMade = ref(0)

let abort: AbortController | null = null

// The download link is a plain GET that cannot be sent again, so a step-up must still hold when it
// leaves. One at the click covers a backup that takes up to four minutes; a longer one asks again.
const STEP_UP_AT_CLICK_SECONDS = 240
const STEP_UP_AT_LINK_SECONDS = 10

/** Step up unless enough of the last step-up is left; Stop pressed meanwhile ends the backup. */
async function steppedUp(seconds: number, signal: AbortSignal): Promise<void> {
  await ensureSteppedUp(seconds, signal)
  signal.throwIfAborted()
}

function showProgress(event: BackupProgressEvent): void {
  backupDownload.progress = {
    percent: Math.max(0, Math.min(100, Number(event.percent) || 0)),
    label: () => backupPhaseLabel(event),
  }
}

async function followLink(token: string, signal: AbortSignal): Promise<void> {
  backupsMade.value += 1
  await steppedUp(STEP_UP_AT_LINK_SECONDS, signal)
  const link = document.createElement('a')
  // The server names the file after the Library and the time here.
  const query = new URLSearchParams({ token, utc_offset: String(-new Date().getTimezoneOffset()) })
  link.href = '/api/backups/download?' + query.toString()
  link.setAttribute('download', '')
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
}

function parseLine(raw: string): BackupProgressEvent | null {
  try {
    return JSON.parse(raw) as BackupProgressEvent
  } catch {
    return null
  }
}

/** Shows each progress line until the last one, which it returns. */
async function readProgress(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<BackupProgressEvent | null> {
  const decoder = new TextDecoder()
  let pending = ''
  let last: BackupProgressEvent | null = null
  while (true) {
    const { value, done } = await reader.read()
    pending += done ? '\n' : decoder.decode(value, { stream: true })
    const lines = pending.split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines) {
      const event = line.trim() ? parseLine(line) : null
      if (!event) continue
      last = event
      if (event.phase === 'ready' && event.token) await followLink(event.token, signal)
      else showProgress(event)
    }
    if (done) return last
  }
}

async function run(signal: AbortSignal, withoutRecordings: boolean): Promise<LiveText> {
  const start = window.prksStartBackupProgress
  if (typeof start !== 'function') return () => t('settings.backup.unavailable')
  // Only an owner may back up; nobody else is asked for a passkey that cannot grant it.
  if (await stepUpRequest(() => getLibraryRole(signal)) !== 'owner') return () => t('settings.backup.ownerOnly')
  await steppedUp(STEP_UP_AT_CLICK_SECONDS, signal)
  showProgress({ phase: 'snapshot', percent: 1 })
  const last = await readProgress(await start(signal, withoutRecordings), signal)
  if (!last || last.phase === 'cancelled') return () => t('settings.backup.phase.cancelled')
  if (last.phase === 'failed') return () => last.error || t('settings.backup.phase.failed')
  const extra = Array.isArray(last.warnings) && last.warnings.length ? ` ${last.warnings.join(' ')}` : ''
  return () => t('settings.backup.phase.ready') + extra
}

export async function startBackupDownload(withoutRecordings = false): Promise<void> {
  if (abort) return
  const current = new AbortController()
  abort = current
  backupDownload.busy = true
  backupDownload.status = NO_TEXT
  try {
    backupDownload.status = await run(current.signal, withoutRecordings)
  } catch (error) {
    const cancelled = current.signal.aborted
    const message = error instanceof Error ? error.message : ''
    backupDownload.status = () => cancelled
      ? t('settings.backup.phase.cancelled')
      : stepUpFailure(error) || message || t('settings.backup.phase.failed')
  } finally {
    abort = null
    backupDownload.busy = false
    backupDownload.progress = null
  }
}

/** The outcome of an earlier backup says nothing about the library now. */
export function forgetBackupOutcome(): void {
  if (!backupDownload.busy) backupDownload.status = NO_TEXT
}

export function stopBackupDownload(): void {
  abort?.abort()
}
