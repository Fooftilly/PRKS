/** Shared playlist display helpers. No durable reads. */
import { joinFacts } from '../../i18n/bidi'
import { formatters, t } from '../../i18n'

export function playlistItemCountLabel(count: number): string {
  const n = Number.isFinite(count) ? count : 0
  return t('playlists.index.itemCount', { count: n })
}

/** Stored titles stay as stored; the fallback is display text only. */
export function playlistTitleText(title: string): string {
  return title || t('playlists.index.fallbackTitle')
}

export function workTitleText(title: string): string {
  return title || t('common.untitled')
}

// Publication dates are calendar days. A bare ISO date would parse as UTC
// midnight and show the previous day in time zones west of Greenwich.
export function playlistVideoSubtitle(channel: string, raw: string): string {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(raw + 'T12:00:00') : null
  // Keep partial or invalid catalogue values intact, including dates JS rolls into the next month.
  const valid = day && day.getDate() === Number(raw.slice(-2))
  const date = valid ? formatters().date(day) : raw
  return joinFacts([channel, date])
}
