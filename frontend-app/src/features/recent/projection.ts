import type { PrksWorkCardOptions } from '../../components/work-card'
import { parseServerInstant } from '../../domain/server-time'
import { formatters, t } from '../../i18n'

/**
 * Already-effective Recent rows. Order is the coordinator's top-N by
 * last_opened_at. This projection does not sort, filter, or read the
 * durable queue.
 */

export interface RecentRow {
  readonly id?: unknown
  readonly title?: unknown
  readonly last_opened_at?: unknown
}

export interface RecentProjection {
  readonly rows: readonly RecentRow[]
  readonly offlineCached: boolean
  readonly generation: number
}

export function acceptRecentRows(value: unknown): RecentRow[] {
  if (!Array.isArray(value)) return []
  const out: RecentRow[] = []
  for (const row of value) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    out.push(row as RecentRow)
  }
  return out
}

export function recentOpenedContext(lastOpenedAt: unknown): PrksWorkCardOptions {
  const opened = parseServerInstant(lastOpenedAt)
  if (!opened) return { subtitle: t('recent.lastOpenedUnknown') }
  const when = formatters().dateTime(opened)
  return { subtitle: t('recent.lastOpened', { when }), timestamp: { icon: 'clock', text: when } }
}

export function buildRecentProjection(input: {
  rows?: unknown
  offlineCached?: boolean
  generation: number
}): RecentProjection {
  return {
    rows: acceptRecentRows(input.rows),
    offlineCached: input.offlineCached === true,
    generation: input.generation,
  }
}
