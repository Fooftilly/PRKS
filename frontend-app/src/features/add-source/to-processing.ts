import { PROCESSING_LINK } from '../../app-shell/catalog'

/** Several files wait in Files for Processing: each needs its own details. */
interface Batch {
  readonly files: readonly File[]
  /** The Folder their drafts start with, or '' for none. */
  readonly folderId: string
}

let waiting: Batch[] = []
let page: ((batch: Batch) => void) | null = null

export function sendToProcessing(files: readonly File[], folderId: string): void {
  const batch = { files, folderId }
  if (page) page(batch)
  else waiting.push(batch)
  window.prksNavigate?.(PROCESSING_LINK.href)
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
