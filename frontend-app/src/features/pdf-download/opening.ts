import { shallowRef } from 'vue'

export const PDF_DOWNLOAD_ID = 'pdf-download-modal'

export type OpenPdfDownload = (workId: string, options?: { returnFocus?: HTMLElement | null }) => void

/** The file that the window is about. */
export const pdfDownloadWork = shallowRef('')

export const openPdfDownload: OpenPdfDownload = (workId, { returnFocus } = {}) => {
  pdfDownloadWork.value = workId
  window.openModal?.(PDF_DOWNLOAD_ID, { returnFocus })
}

/** Details and the PDF toolbar are classic script. */
export function registerPdfDownload(target: Window = window): void {
  target.prksOpenPdfDownload = openPdfDownload
}
