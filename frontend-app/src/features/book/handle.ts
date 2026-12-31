/** What the rest of PRKS asks of the book that a pane shows: `works-pdf.js` reads it as the pane's resource `book`. */
import { inject } from 'vue'
import { detailEditOwnerKey, type EditOwner } from '../detail-edit-leave'

/** The document of the file, as `prksReadAssetPages` gives it. */
export interface ShownDocument {
  readonly asset_id: string
  readonly document_version: string
  readonly source_sha256?: string | null
}

export interface BookHandle {
  readonly workId: string
  readonly assetId: string
  /** The Passage that the next capture corrects, or an empty text. */
  correction: string
  document: () => ShownDocument | null
  /** The highlights, for the links that the editor of the notes offers. */
  highlights: () => { id: string; displayText: string }[]
  showHighlight: (id: string) => void
  showPassage: (id: string) => void
}

export interface BookOwner extends EditOwner {
  generation?: number
  suspended?: boolean
  isCurrent?: (generation: number) => boolean
  setResource?: (name: string, value: unknown) => void
  getResource?: (name: string) => unknown
}

export function useBookOwner() {
  const owner = inject(detailEditOwnerKey, null) as BookOwner | null
  const generation = owner?.generation ?? 0
  return {
    owner,
    generation,
    tabId: String(owner?.tabId ?? ''),
    /** The pane still shows this book, and somebody can see it. */
    shown: () => !owner || (!owner.destroyed && !owner.suspended && (owner.isCurrent?.(generation) ?? true)),
  }
}
