import { t } from '../../i18n'
import { emptyParagraphHtml, researchMarkdownHtml as renderResearchMarkdown } from '../../research-index/markdown'

/** Concept detail empty sentence over the shared markdown boundary. */
export function researchMarkdownHtml(text: string | null | undefined): string {
  return renderResearchMarkdown(text, emptyParagraphHtml(t('concepts.detail.noDefinition')))
}
