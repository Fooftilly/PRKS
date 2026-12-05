/** One count, taken from the same flags the export toggles render as aria-checked. */
import { t } from '../../i18n'

export function bibtexExportSummary(included: readonly boolean[]): string {
  const total = included.length
  let on = 0
  for (const value of included) {
    if (value) on += 1
  }
  return t('settings.export.bibtexSummary', { on, total })
}
