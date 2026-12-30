/** Copies the citation of one file: the buttons in its Details and the commands in Search or jump. */
import { requestFailureText } from '../../api/failure-text'
import { PrksApiError } from '../../api/http'
import { t } from '../../i18n'
import { exportCitations } from './export'
import { effectiveCitationStyle, readStyleOf } from './styles'

export type CopiedCitation = 'formatted' | 'bibtex'

/** What went wrong, or '' when the citation is on the clipboard. */
export async function copyCitation(workId: string, workStyle: string, kind: CopiedCitation): Promise<string> {
  try {
    if (kind === 'formatted') await readStyleOf(workStyle)
    await exportCitations([workId], kind, () => effectiveCitationStyle(workStyle))
    return ''
  } catch (error) {
    if (error instanceof Error && error.name === 'CitationExportError') return error.message
    return error instanceof PrksApiError || error instanceof TypeError
      ? requestFailureText(error, () => t('citations.offline'))() : t('common.status.copyFailed')
  }
}
