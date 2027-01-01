import { getProcessingItem, type ProcessingItemPdf } from '../../../api/processing-items'
import { dropPdfUpload, startPdfUpload, type PdfUploadKeys } from '../../../api/works-create'
import { isSoundType } from '../../sound/formats'

/** How long to wait before each question whether the server has read the PDF. */
const READ_DELAYS_MS = [300, 700, 1000, 2000, 4000, 8000, 15000]

/**
 * What the chosen PDF says about itself. The PDF goes up as soon as it is
 * chosen, because the server reads it; Create then uses the same upload.
 * This is a help only: a failure is silent, and Create tells it if it stays.
 */
export function pdfDetails(found: (pdf: ProcessingItemPdf) => void, uploaded: (itemId: string) => void) {
  let current: { keys: PdfUploadKeys; stop: AbortController } | null = null
  let held = false
  let waiting: ProcessingItemPdf | null = null

  async function read(id: string, signal: AbortSignal): Promise<void> {
    for (const delay of READ_DELAYS_MS) {
      await new Promise(resolve => { setTimeout(resolve, delay) })
      if (signal.aborted) return
      const item = await getProcessingItem(id, signal)
      if (signal.aborted || item.status !== 'ready') return
      if (item.pdf) {
        if (held) waiting = item.pdf
        else found(item.pdf)
        return
      }
    }
  }

  return {
    start(file: File, keys: PdfUploadKeys): void {
      const stop = new AbortController()
      waiting = null
      current = { keys, stop }
      void startPdfUpload(file, keys)
        .then((id) => {
          if (!id || stop.signal.aborted) return undefined
          uploaded(id)
          // Nothing reads a sound file.
          return isSoundType(file.type) ? undefined : read(id, stop.signal)
        })
        .catch(() => undefined)
    },
    /** Create sent this PDF and waits for the next press: `drop` takes it back. */
    keep(keys: PdfUploadKeys): void {
      this.drop()
      current = { keys, stop: new AbortController() }
    },
    /** Create runs: the fields stay as they are now. The upload goes on. */
    hold(): void {
      held = true
    },
    /** Create ended. A form that is still open gets what came meanwhile. */
    release(): void {
      held = false
      const pdf = waiting
      waiting = null
      if (pdf) found(pdf)
    },
    /** Another PDF, or none. An upload that no Create used leaves the queue again. */
    drop(): void {
      waiting = null
      if (!current) return
      current.stop.abort()
      void dropPdfUpload(current.keys)
      current = null
    },
  }
}
