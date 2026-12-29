/** The citations bridge for classic callers: the Copy BibTeX button of Work Details waits on `settleBibtexProfile`. */
import { settleBibtexProfile } from './bibtex-profile'

export interface CitationsBridge {
  /** False when a pending BibTeX export-profile save failed. */
  settleBibtexProfile(): Promise<boolean>
}

export function registerCitationsBridge(target: Window = window): void {
  target.prksCitations = { settleBibtexProfile }
}
