/** Backup progress copy. The bytes and the request stay in `api.js`. */
import { formatters, t } from '../../i18n'

export interface BackupProgressEvent {
  phase?: string
  percent?: number
  files_done?: number
  files_total?: number
  error?: string
  token?: string
  filename?: string
  warnings?: string[]
}

export function backupPhaseLabel(event: BackupProgressEvent | null | undefined): string {
  const phase = String(event && event.phase ? event.phase : '')
  const filesDone = Number(event && event.files_done) || 0
  const filesTotal = Number(event && event.files_total) || 0
  const files = { done: filesDone, total: filesTotal }
  if (phase === 'snapshot') return t('settings.backup.phase.snapshot')
  if (phase === 'archiving') return filesTotal > 0 ? t('settings.backup.phase.archivingFiles', files) : t('settings.backup.phase.archiving')
  if (phase === 'verifying') return filesTotal > 0 ? t('settings.backup.phase.verifyingFiles', files) : t('settings.backup.phase.verifying')
  if (phase === 'ready') return t('settings.backup.phase.ready')
  if (phase === 'cancelled') return t('settings.backup.phase.cancelled')
  if (phase === 'failed') return (event && event.error) || t('settings.backup.phase.failed')
  return t('settings.backup.phase.preparing')
}

export function formatBackupCreated(iso: unknown): string {
  const raw = String(iso || '').trim()
  if (!raw) return ''
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return raw
  return formatters().dateTime(date)
}

export function backupSummaryRows(summary: Record<string, unknown> | null | undefined): Array<{ label: string; value: string }> {
  const source = summary && typeof summary === 'object' ? summary : {}
  const pdfs = source.pdf_files ?? source.managed_pdfs ?? ''
  const rows: Array<[string, unknown]> = [
    [t('settings.backup.summary.created'), formatBackupCreated(source.created_at)],
    [t('settings.backup.summary.works'), source.works ?? ''],
    [t('settings.backup.summary.pdfs'), pdfs],
    [t('settings.backup.summary.persons'), source.persons ?? ''],
    [t('settings.backup.summary.annotations'), source.annotations ?? ''],
  ]
  const out: Array<{ label: string; value: string }> = []
  for (const [label, raw] of rows) {
    const value = String(raw ?? '')
    if (!value && value !== '0') continue
    out.push({ label, value })
  }
  return out
}

export function textIndexSummary(out: Record<string, unknown>): string {
  const processed = Number(out.processed || 0)
  const updated = Number(out.updated || 0)
  const unchanged = Number(out.unchanged || 0)
  const empty = Number(out.empty || 0)
  const failed = Number(out.failed || 0)
  const orphans = Number(out.removed_orphans || 0)
  const parts: string[] = []
  if (updated) parts.push(t('settings.maintenance.textIndex.rebuilt', { count: updated }))
  if (unchanged) parts.push(t('settings.maintenance.textIndex.current', { count: unchanged }))
  if (empty) parts.push(t('settings.maintenance.textIndex.empty', { count: empty }))
  if (failed) parts.push(t('settings.maintenance.textIndex.failed', { count: failed }))
  const message = parts.length
    ? t('settings.maintenance.textIndex.doneWithParts', { count: processed, parts: formatters().list(parts, 'unit') })
    : t('settings.maintenance.textIndex.done', { count: processed })
  return orphans ? `${message} ${t('settings.maintenance.textIndex.orphans', { count: orphans })}` : message
}
