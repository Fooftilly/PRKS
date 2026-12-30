import { shallowRef } from 'vue'
import { t } from '../i18n'

export const WORK_PREVIEW_MODAL = 'work-preview-modal'

export interface WorkPreview {
  title: string
  /** The file to open. A picture of a note has none. */
  href?: string
  src: string
  /** The PDF page of the thumbnail. Empty for a video. */
  page: string
  /** The workspace tab whose list shows the card. Open file uses it. */
  tabId?: string
  /** The card, which can name the place that a search found. A picture of a note has none. */
  card?: HTMLElement
}

/** The file whose larger thumbnail the preview dialog shows. */
export const workPreview = shallowRef<WorkPreview | null>(null)

/** False when the thumbnail URL may not load. */
export function openWorkPreview(preview: WorkPreview, returnFocus: HTMLElement): boolean {
  const src = window.prksSafeWorkThumbSrc?.(preview.src)
  if (!src) return false
  show({ ...preview, src }, returnFocus)
  return true
}

function show(preview: WorkPreview, returnFocus: HTMLElement): void {
  workPreview.value = preview
  window.openModal?.(WORK_PREVIEW_MODAL, { returnFocus })
}

/** Shows a picture of a note large. The sanitizer made its address and gave it the role of a button. */
export function openNotePicture(event: Event): void {
  const picture = event.target
  if (event.defaultPrevented || !(picture instanceof HTMLImageElement) || !picture.matches('img[role="button"]')) return
  if (event instanceof KeyboardEvent && event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  show({ title: picture.alt || t('components.workPreview.picture'), src: picture.src, page: '' }, picture)
}
