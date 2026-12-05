/** Display text for the Storage settings panel (#720). Pure: no I/O. */
import { FILE_SIZE_UNITS, fileSizeText } from '../../domain/labels'
import { formatters, t, type PlainMessageKey } from '../../i18n'
import type { StorageStatus } from '../../api/storage-status'

export interface StorageFactRow {
  id: string
  label: string
  value: string
}

export interface StorageRows {
  source: string
  configuredDiffers: boolean
  database: string
  objects: StorageFactRow[]
  folder: StorageFactRow[]
}

const SOURCE_LABELS: Record<string, PlainMessageKey> = {
  cli: 'settings.storage.source.cli',
  env: 'settings.storage.source.env',
  config_file: 'settings.storage.source.configFile',
  platform_default: 'settings.storage.source.default',
  development_default: 'settings.storage.source.default',
}

const NETWORK_LABELS: Record<string, PlainMessageKey> = {
  local: 'settings.storage.network.local',
  network: 'settings.storage.network.network',
  uncertain: 'settings.storage.network.uncertain',
  unknown: 'settings.storage.network.unknown',
}

const NORMALIZATION_LABELS: Record<string, PlainMessageKey> = {
  preserved: 'settings.storage.normalization.preserved',
  insensitive: 'settings.storage.normalization.insensitive',
  normalized: 'settings.storage.normalization.normalized',
}

/** A label for a known code; an unknown code is shown as it came. */
function labelOf(table: Record<string, PlainMessageKey>, code: string): string {
  const key = table[code]
  return key ? t(key) : code
}

export function formatStorageBytes(bytes: number): string {
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < FILE_SIZE_UNITS.length - 1) {
    value /= 1024
    unit += 1
  }
  if (unit === 0) return fileSizeText(bytes, 'B')
  const digits = value < 10 ? 1 : 0
  return fileSizeText(value, FILE_SIZE_UNITS[unit], { maximumFractionDigits: digits, minimumFractionDigits: digits })
}

function count(value: number): string {
  return formatters().number(value)
}

function yesNo(value: boolean | null, yes: string, no: string): string {
  if (value === null) return t('settings.storage.notMeasured')
  return value ? yes : no
}

function databaseText(status: StorageStatus): string {
  const { host, port, name } = status.database
  const server = host ? (port ? `${host}:${port}` : host) : port ? t('settings.storage.databasePort', { port }) : null
  const where = [server, name].filter(Boolean).join('/')
  return where ? t('settings.storage.databaseAt', { where }) : t('settings.storage.database')
}

export function storageRows(status: StorageStatus): StorageRows {
  const objects = status.objects
  const fs = status.filesystem
  const identity = status.identity
  return {
    source: t(SOURCE_LABELS[status.root.source ?? ''] ?? 'settings.storage.source.host'),
    configuredDiffers: status.root.configured !== status.root.resolved,
    database: databaseText(status),
    objects: objects
      ? [
          { id: 'referenced', label: t('settings.storage.row.referenced'), value: count(objects.referenced) },
          { id: 'missing', label: t('settings.storage.row.missing'), value: count(objects.missing) },
          { id: 'pending_cleanup', label: t('settings.storage.row.pendingCleanup'), value: count(objects.pending_cleanup) },
          { id: 'orphans', label: t('settings.storage.row.orphans'), value: count(objects.orphans) },
          { id: 'held', label: t('settings.storage.row.held'), value: count(objects.held) },
        ]
      : [{ id: 'unavailable', label: t('settings.storage.row.fileCounts'), value: t('settings.storage.row.couldNotRead') }],
    folder: [
      { id: 'storage_root_id', label: t('settings.storage.row.storageId'), value: identity.storage_root_id ?? t('settings.storage.row.markerUnreadable') },
      { id: 'layout_version', label: t('settings.storage.row.layoutVersion'), value: identity.layout_version === null ? t('settings.storage.row.unknown') : String(identity.layout_version) },
      { id: 'relocation_state', label: t('settings.storage.row.storageMove'), value: identity.relocation_state === 'none' ? t('settings.storage.row.none') : identity.relocation_state },
      { id: 'filesystem_type', label: t('settings.storage.row.filesystem'), value: fs.filesystem_type ?? t('settings.storage.row.unknown') },
      { id: 'network', label: t('settings.storage.row.disk'), value: labelOf(NETWORK_LABELS, fs.network) },
      { id: 'case_sensitive', label: t('settings.storage.row.caseNames'), value: yesNo(fs.case_sensitive, t('settings.storage.row.differentFiles'), t('settings.storage.row.sameFile')) },
      { id: 'normalization', label: t('settings.storage.row.unicodeNames'), value: fs.normalization ? labelOf(NORMALIZATION_LABELS, fs.normalization) : t('settings.storage.notMeasured') },
      { id: 'directory_fsync', label: t('settings.storage.row.directorySync'), value: yesNo(fs.directory_fsync, t('settings.storage.row.supported'), t('settings.storage.row.notSupported')) },
    ],
  }
}
