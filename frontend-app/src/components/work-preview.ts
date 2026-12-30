import { shallowRef } from 'vue'

export const WORK_PREVIEW_MODAL = 'work-preview-modal'

export interface WorkPreview {
  title: string
  href: string
  src: string
  /** The PDF page of the thumbnail. Empty for a video. */
  page: string
  /** The workspace tab whose list shows the card. Open file uses it. */
  tabId?: string
  /** The card, which can name the place that a search found. */
  card: HTMLElement
}

/** The file whose larger thumbnail the preview dialog shows. */
export const workPreview = shallowRef<WorkPreview | null>(null)

/** False when the thumbnail URL may not load. */
export function openWorkPreview(preview: WorkPreview, returnFocus: HTMLElement): boolean {
  const src = window.prksSafeWorkThumbSrc?.(preview.src)
  if (!src) return false
  workPreview.value = { ...preview, src }
  window.openModal?.(WORK_PREVIEW_MODAL, { returnFocus })
  return true
}
