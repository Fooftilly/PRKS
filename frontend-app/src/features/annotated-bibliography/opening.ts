import { shallowRef } from 'vue'

export const ANNOTATED_BIBLIOGRAPHY_ID = 'annotated-bibliography-modal'

/** Files that stand together, under a heading when there is one. */
export interface BibliographyPart {
  readonly heading?: string
  /** 1 for a heading of the first level. */
  readonly level?: number
  readonly workIds: readonly string[]
}

export interface BibliographyRequest {
  /** The name of the folder or project; none for a selection. */
  readonly title?: string
  readonly parts: readonly BibliographyPart[]
}

export const bibliographyRequest = shallowRef<BibliographyRequest | null>(null)

export function openAnnotatedBibliography(request: BibliographyRequest): void {
  bibliographyRequest.value = request
  window.openModal?.(ANNOTATED_BIBLIOGRAPHY_ID)
}
