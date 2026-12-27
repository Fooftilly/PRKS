import { reactive } from 'vue'
import { NO_TEXT, type LiveText } from '../../i18n'

/**
 * One verified backup, shared by the Settings Backup panel, "Bring back from
 * this backup" and the "Replace library?" confirmation dialog (#1036). The panel stages and verifies the
 * backup and owns the restore call; the dialog, which ModalHost renders,
 * only collects the typed confirmation and asks the panel to restore.
 */
export const RESTORE_CONFIRM_WORD = 'RESTORE'

export const restoreSession = reactive({
  /** A verify or a restore is running. */
  busy: false,
  /** Names the verified upload that the server holds, or ''. */
  token: '',
  /** The verified backup's summary, which the dialog compares with the current library. */
  backup: null as Record<string, unknown> | null,
  /** The dialog shows both libraries, so the word can be typed. */
  compared: false,
  /** The confirmation dialog's typed word and its outcome line. */
  confirmText: '',
  confirmStatus: NO_TEXT as LiveText,
})

let restoreHandler: (() => Promise<void>) | null = null

/** The Backup panel installs its restore while it is mounted. */
export function setRestoreHandler(handler: (() => Promise<void>) | null): void {
  restoreHandler = handler
}

export function confirmReady(): boolean {
  return !restoreSession.busy && restoreSession.token !== '' && restoreSession.compared && restoreSession.confirmText.trim() === RESTORE_CONFIRM_WORD
}

/** The dialog's Restore: runs the panel's restore once the word is typed. */
export function requestRestore(): Promise<void> {
  if (!confirmReady() || !restoreHandler) return Promise.resolve()
  return restoreHandler()
}

export function resetRestoreConfirm(): void {
  restoreSession.compared = false
  restoreSession.confirmText = ''
  restoreSession.confirmStatus = NO_TEXT
}
