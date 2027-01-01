import { t } from '../../i18n'
import { argumentCreateFailure } from './create'
import { argumentTargetPickerItems } from './intents'
import type { ArgumentKind } from './types'

export interface PassageSource {
  work_id: string
  passage_id: string
  pages: string
}

type Choice = { id: string; name: string } | { create: ArgumentKind; name: string }

function choose(rows: Parameters<typeof argumentTargetPickerItems>[0], quote: string): Promise<Choice | null> {
  const items = argumentTargetPickerItems(rows, [], '')
  return new Promise((resolve) => {
    window.prksOpenResearchPicker?.({
      title: t('arguments.dialog.pickForPassage'),
      context: quote,
      items: () => items,
      createItems: (name) => [
        { kind: 'argument', label: t('work.notes.createArgument', { name }) },
        { kind: 'stance', label: t('work.notes.createStance', { name }) },
      ],
      onPick: (id) => resolve({ id, name: items.find((item) => item.id === id)?.label ?? id }),
      onCreate: (name, kind) => resolve({ create: kind === 'stance' ? 'stance' : 'argument', name }),
      onClose: () => resolve(null),
    })
  })
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : ''
}

/**
 * Asks for an Argument or Stance, an existing one or a new one, and gives it
 * the Passage as a source. Null when nothing was chosen or saved. `shown`
 * false: the reader is gone, so no picker opens.
 */
export async function citePassageInArgument(
  source: PassageSource,
  quote: string,
  shown: () => boolean,
): Promise<{ name: string; added: boolean } | null> {
  if (!window.prksOpenResearchPicker) return null
  const rows = (await window.fetchArguments?.()) ?? []
  if (!shown()) return null
  const choice = await choose(rows, quote)
  if (!choice) return null
  try {
    if ('id' in choice) return { name: choice.name, added: (await window.addArgumentSource?.(choice.id, source)) === true }
    await window.createArgument?.({ name: choice.name, kind: choice.create, sources: [source] })
    return { name: choice.name, added: true }
  } catch (error) {
    const failure = 'create' in choice
      ? argumentCreateFailure(choice.create)
      : { title: t('common.dialogTitle.couldNotSave'), fallback: t('localSave.argument.failed.sources') }
    if (shown()) await window.prksAlertDialog?.({ title: failure.title, message: messageOf(error) || failure.fallback })
    return null
  }
}
