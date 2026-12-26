/**
 * Formats citations in the style a surface uses now (Citation V1, #41).
 *
 * The Work preview and the selection export both format through this module.
 */
import type { CslItem } from '../../api/citations'
import { PrksApiError } from '../../api/http'
import { formatCitations, type FormattedBibliography } from './engine'
import { isImportedStyleId, refreshCitationStyles } from './styles'

/**
 * Format in the style `currentStyle` answers. An imported style another
 * session deleted answers 404 while this page still names it: read the styles
 * and the Library's default again, and format once more if the style changed.
 */
export async function formatInCurrentStyle(
  items: readonly CslItem[],
  currentStyle: () => string,
): Promise<FormattedBibliography> {
  const tried = currentStyle()
  try {
    return await formatCitations(items, tried)
  } catch (error) {
    if (!(isImportedStyleId(tried) && error instanceof PrksApiError && error.status === 404)) throw error
    await refreshCitationStyles()
    const style = currentStyle()
    if (style === tried) throw error
    return formatCitations(items, style)
  }
}
