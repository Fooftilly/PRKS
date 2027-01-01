/**
 * What a restore did, told after it. The restored library needs a new page,
 * so the result waits in `sessionStorage` until the person has read it: a
 * start can reload once more before then.
 */
import { t } from '../../i18n'
import { contentsText, formatBackupCreated } from './backup-format'

const RESULT_KEY = 'prks.restoreResult.v1'

function clear(): void {
  try {
    sessionStorage.removeItem(RESULT_KEY)
  } catch {
    // Without storage there is nothing to remove.
  }
}

export function keepRestoreResult(summary: Record<string, unknown>): void {
  try {
    sessionStorage.setItem(RESULT_KEY, JSON.stringify(summary))
  } catch {
    // Without storage the page reloads with no message; the restore itself is done.
  }
}

export function showRestoreResult(): void {
  let summary: Record<string, unknown> | null = null
  try {
    summary = JSON.parse(sessionStorage.getItem(RESULT_KEY) ?? 'null') as Record<string, unknown> | null
  } catch {
    clear()
  }
  if (!summary || !window.prksAlertDialog) return
  const time = formatBackupCreated(summary.created_at)
  const contents = contentsText(summary)
  const missing = Number(summary.files_left_out) || 0
  void window.prksAlertDialog({
    title: t('settings.restore.doneTitle'),
    message: [
      time ? t('settings.restore.doneFrom', { time }) : t('settings.restore.done'),
      contents ? t('settings.restore.contains', { contents }) : '',
      missing ? t('settings.restore.missingRecordings', { count: missing }) : '',
      t('settings.restore.indexing'),
    ].filter(Boolean).join(' '),
  }).then(clear)
}
