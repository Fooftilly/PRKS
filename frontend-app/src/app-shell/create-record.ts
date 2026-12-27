import { argumentCreateFailure, createArgumentEntry } from '../features/arguments/create'
import { createPositionEntry } from '../features/positions/create'
import { promptProject } from '../features/projects/intents'
import { t } from '../i18n'

export type NamedRecordKind = 'project' | 'concept' | 'position' | 'argument'

interface FocusedPage {
  generation?: number
  destroyed?: boolean
  lastResolvedRoute?: { name?: string } | null
}

/**
 * Creates a record from the application frame, which owns no page: it stops
 * when the page that was focused is gone. A Work stays open in its tab and the
 * new record opens in front of it.
 */
export async function createNamedRecord(kind: NamedRecordKind): Promise<void> {
  if (window.prksIsModalConfirmOpen?.()) return
  const page = window.prksGetFocusedTabContext?.() as FocusedPage | null | undefined
  const generation = page?.generation
  const current = () => window.prksGetFocusedTabContext?.() === page && !page?.destroyed && page?.generation === generation
  const reading = page?.lastResolvedRoute?.name === 'work'
  const open = (hash: string) => {
    if (reading) window.prksNavigate?.(hash, { target: 'new-tab', activate: true })
    else window.prksNavigate?.(hash)
  }
  if (kind === 'project') return promptProject(current, open)
  if (kind === 'position') return createPositionEntry({ current, open })
  if (kind === 'concept') {
    await window.prksCreateConceptFlow?.(undefined, { generation, isCurrent: current, open })
    return
  }
  return createArgumentEntry({
    kind: 'argument',
    title: t('arguments.index.newArgument'),
    failure: argumentCreateFailure('argument'),
    tabId: undefined,
    current,
    open,
  })
}
