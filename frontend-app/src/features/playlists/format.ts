/** Display helpers copied from the legacy playlist renderer. No durable reads. */
import { formatters, t } from '../../i18n'

export function formatPlaylistPublishedDate(raw: unknown): string {
  const s = String(raw || '').trim()
  if (!s) return ''
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!iso) return s
  return `${iso[3]}/${iso[2]}/${iso[1]}`
}

export function playlistWorkSubtitle(work: {
  author_text?: unknown
  published_date?: unknown
}): string {
  const channel = String(work.author_text || '').trim()
  const published = formatPlaylistPublishedDate(work.published_date)
  if (channel && published) return `${channel} · ${published}`
  return channel || published || ''
}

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
export function videoChoiceSubtitle(channel: string, raw: string): string {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? formatters().date(raw + 'T12:00:00') || raw : raw
  return [channel, date].filter(Boolean).join(' · ')
}
