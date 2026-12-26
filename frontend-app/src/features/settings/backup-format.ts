/** Backup progress copy. The bytes and the request stay in `api.js`. */
import { formatters, t } from '../../i18n'

export interface BackupProgressEvent {
  phase?: string
  percent?: number
  files_done?: number
  files_total?: number
  error?: string
  token?: string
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

type Contents = Record<string, unknown>

const COUNTS = [
  { name: 'works', text: (count: number) => t('settings.restore.count.works', { count }) },
  { name: 'pdf_files', text: (count: number) => t('settings.restore.count.pdfs', { count }) },
  { name: 'persons', text: (count: number) => t('settings.restore.count.persons', { count }) },
  { name: 'annotations', text: (count: number) => t('settings.restore.count.annotations', { count }) },
] as const

/** "278 Works, 250 PDFs, 15 Persons and 40 annotations", without the counts an archive does not name. */
export function contentsText(contents: Contents): string {
  return formatters().list(COUNTS.filter(({ name }) => typeof contents[name] === 'number')
    .map(({ name, text }) => text(contents[name] as number)))
}

/** What the backup has fewer of than the library now, or ''. */
export function fewerText(library: Contents, backup: Contents): string {
  return formatters().list(COUNTS.flatMap(({ name, text }) => {
    const missing = Number(library[name]) - Number(backup[name] ?? NaN)
    return missing > 0 ? [text(missing)] : []
  }))
}

export function isOlder(backupCreated: unknown, libraryChanged: unknown): boolean {
  return Date.parse(String(backupCreated)) < Date.parse(String(libraryChanged))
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
