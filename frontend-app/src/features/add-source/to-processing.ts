import { PROCESSING_LINK } from '../../app-shell/catalog'

/** Several files wait in Files for Processing: each needs its own details. */
interface Batch {
  readonly files: readonly File[]
  /** The Folder their drafts start with, or '' for none. */
  readonly folderId: string
}

let waiting: Batch[] = []
let page: ((batch: Batch) => void) | null = null

/** Opens the page in the tab `tabId`, or in the focused one. */
export async function sendToProcessing(files: readonly File[], folderId: string, tabId = ''): Promise<void> {
  const batch = { files, folderId }
  // Opening the page again would replace the queue that shows this upload.
  if (page) return page(batch)
  waiting.push(batch)
  const opened: unknown = await window.prksNavigate?.(PROCESSING_LINK.href, tabId ? { tabId } : {})
  // The user stayed on a page with unsaved changes: nothing of this drop may start later.
  if (opened === false) waiting = waiting.filter((one) => one !== batch)
}

/** The open Files for Processing page takes what waits and what comes. Returns how to stop. */
export function receiveForProcessing(take: (batch: Batch) => void): () => void {
  page = take
  const come = waiting
  waiting = []
  come.forEach(take)
  return () => {
    if (page === take) page = null
  }
}
