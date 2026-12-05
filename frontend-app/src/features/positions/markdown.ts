import { t } from '../../i18n'
import { emptyParagraphHtml, researchMarkdownHtml as renderResearchMarkdown } from '../../research-index/markdown'

export function researchMarkdownHtml(text: string | null | undefined): string {
  return renderResearchMarkdown(text, emptyParagraphHtml(t('positions.detail.noDescription')))
}
