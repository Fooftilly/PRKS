import type { AlikeWork } from '../../api/works-alike'
import { t } from '../../i18n'
import { joinFacts } from '../../i18n/bidi'

/** What follows a file's title: its author, year and folder. */
export function alikeFacts(work: AlikeWork): string {
  const facts = joinFacts([work.author, work.year, work.folder ? t('alike.inFolder', { folder: work.folder.title }) : ''])
  return facts ? ` · ${facts}` : ''
}
