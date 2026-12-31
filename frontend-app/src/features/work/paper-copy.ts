import { t } from '../../i18n'

/** The paper copy of a file, as pages show it. */
export interface PaperCopy {
  readonly onPaper: boolean
  readonly paperPlace: string
  /** dd/mm/yyyy, or '' for a copy that is not borrowed. */
  readonly borrowedUntil: string
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function paperCopy(work: Record<string, unknown> | null | undefined): PaperCopy {
  if (text(work?.copy_kind) !== 'paper') return { onPaper: false, paperPlace: '', borrowedUntil: '' }
  const until = text(work?.borrowed_until)
  return {
    onPaper: true,
    paperPlace: text(work?.copy_place),
    borrowedUntil: window.prksFormatPublishedForDisplay?.(until) ?? until,
  }
}

/** The one line for a file on paper, or '' for any other file. */
export function paperCopyLine(work: Record<string, unknown> | null | undefined): string {
  const { onPaper, paperPlace, borrowedUntil } = paperCopy(work)
  if (!onPaper) return ''
  return [t('work.paper.onPaper'), paperPlace, borrowedUntil && t('work.paper.until', { date: borrowedUntil })]
    .filter(Boolean).join(' · ')
}

export function paperSearchHref(place: string): string {
  const params = new URLSearchParams({ copy_kind: 'paper' })
  if (place) params.set('copy_place', place)
  return `#/search?${params}`
}
