/**
 * The citations bridge for classic callers (Citation V1, #41).
 *
 * The selection toolbar (`frontend/js/work-selection.js`) offers Cite… for
 * the selected Works and calls `window.prksCitations`, so the request,
 * formatting, clipboard and download stay in this one module.
 */
import { t } from '../../i18n'
import { openAnnotatedBibliography } from '../annotated-bibliography/opening'
import { showMessage } from '../undo/undo'
import { settleBibtexProfile } from './bibtex-profile'
import { copyCitation, type CopiedCitation } from './copy'
import { exportCitations, incompleteCitations, type CitationExportKind, type CitationExportResult, type IncompleteCitation } from './export'
import { citationStyleLabel, libraryCitationStyle } from './styles'

export interface CitationsBridge {
  exportSelection(workIds: readonly string[], kind: CitationExportKind): Promise<CitationExportResult>
  /** Which of the Works have no author, year or title to cite. */
  incompleteSelection(workIds: readonly string[]): Promise<IncompleteCitation[]>
  libraryStyleLabel(): string
  /** Opens the window for a bibliography with a few sentences under each entry. */
  openAnnotated(workIds: readonly string[]): void
  /** Copies the citation of the open file and says so in the message at the bottom of the page. */
  copyWork(work: { id: string, citation_style?: string }, kind: CopiedCitation): Promise<void>
  /** False when a pending BibTeX export-profile save failed. */
  settleBibtexProfile(): Promise<boolean>
}

const KINDS = new Set<CitationExportKind>(['formatted', 'bibtex', 'bib-file', 'csl-json-file'])

export function citationsBridge(): CitationsBridge {
  return {
    exportSelection(workIds, kind) {
      if (!KINDS.has(kind)) return Promise.reject(new Error('Unknown citation export.'))
      const ids = Array.isArray(workIds) ? workIds.filter((id): id is string => typeof id === 'string') : []
      return exportCitations(ids, kind)
    },
    incompleteSelection: incompleteCitations,
    libraryStyleLabel: () => citationStyleLabel(libraryCitationStyle()),
    openAnnotated: (workIds) => openAnnotatedBibliography({ parts: [{ workIds: [...workIds] }] }),
    async copyWork(work, kind) {
      const refused = await copyCitation(work.id, work.citation_style ?? '', kind)
      showMessage(refused || t(kind === 'bibtex' ? 'citations.bibtexCopied' : 'citations.copied'))
    },
    settleBibtexProfile,
  }
}

export function registerCitationsBridge(target: Window = window): void {
  target.prksCitations = citationsBridge()
}
