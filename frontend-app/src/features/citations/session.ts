/** The citations bridge for classic callers: the commands of Search or jump that copy the citation of the open file. */
import { t } from '../../i18n'
import { showMessage } from '../undo/undo'
import { copyCitation, type CopiedCitation } from './copy'

export interface CitationsBridge {
  /** Says in the message at the bottom of the page how it went. */
  copyWork(work: { id: string, citation_style?: string }, kind: CopiedCitation): Promise<void>
}

export function registerCitationsBridge(target: Window = window): void {
  target.prksCitations = {
    async copyWork(work, kind) {
      const refused = await copyCitation(work.id, work.citation_style ?? '', kind)
      showMessage(refused || t(kind === 'bibtex' ? 'citations.bibtexCopied' : 'citations.copied'))
    },
  }
}
