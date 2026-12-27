import { t } from '../../i18n'
import { chooseForSameName } from '../../research-index/sameName'

export interface PositionCreation {
  /** The page that asked still owns its pane. */
  current: () => boolean
  open: (hash: string) => void
}

/** Asks for a name, creates the Position, then opens it (or the one that has the name). */
export async function createPositionEntry({ current, open }: PositionCreation): Promise<void> {
  const name = (await window.prksPromptTextDialog?.({
    title: t('positions.index.new'),
    requiredField: t('common.field.name'),
    okLabel: t('arguments.dialog.create'),
  }))?.trim()
  if (!name || !current()) return
  const choice = await chooseForSameName(name, window.fetchPositions, {
    title: t('positions.dialog.sameNameTitle'),
    message: existing => t('positions.dialog.sameNameMessage', { name: existing }),
  }, current)
  if (!choice) return
  let id = 'open' in choice ? choice.open : ''
  if (!id) {
    const fallback = t('positions.dialog.couldNotCreateFallback')
    try {
      if (typeof window.createPosition !== 'function') throw new Error(fallback)
      id = (await window.createPosition({ name }))?.id ?? ''
    } catch (err) {
      if (!current()) return
      await window.prksAlertDialog?.({
        title: t('positions.dialog.couldNotCreate'),
        message: (err instanceof Error && err.message) || fallback,
      })
      return
    }
  }
  if (id && current()) open(`#/positions/${encodeURIComponent(id)}`)
}
