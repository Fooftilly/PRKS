import { workCardMatchesFilter } from '../../components/work-card'
import { nameFilterKey } from '../name-filter'
import { parseServerInstant } from '../../domain/server-time'
import { formatters } from '../../i18n'
import type { FolderRow, RecentlyAddedWork } from './types'

/** Concise scan-friendly date, e.g. "Sep 5, 2026". No exact time. */
export function recentlyAddedDateLabel(createdAt: unknown): string {
  return formatters().date(parseServerInstant(createdAt))
}

/** The classic effective-Work overlay owns pending metadata; this only asks it. */
export function effectiveRecentlyAddedRows(acknowledged: RecentlyAddedWork[]): RecentlyAddedWork[] {
  const fn = window.prksEffectiveProjectionRows
  if (typeof fn !== 'function') return acknowledged
  const rows = fn(acknowledged, 'recently-added')
  return Array.isArray(rows) ? (rows as RecentlyAddedWork[]) : acknowledged
}

/**
 * Local filter over effective rows: bibliographic fields, status, type, and
 * the title of the Work's folder.
 */
export function recentlyAddedMatchesQuery(
  work: RecentlyAddedWork,
  query: string,
  folders: readonly FolderRow[],
): boolean {
  const needle = nameFilterKey(String(query || ''))
  if (!needle || !work) return true
  const fid = work.folder_id != null ? String(work.folder_id).trim() : ''
  const folder = fid ? folders.find((f) => f.id === fid) : undefined
  return workCardMatchesFilter(work, needle, folder ? [folder.title] : [])
}
