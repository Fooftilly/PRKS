import { argumentCreateFailure, createArgumentEntry } from '../features/arguments/create'
import { createPositionEntry } from '../features/positions/create'
import { t } from '../i18n'

export type NamedRecordKind = 'concept' | 'position' | 'argument'

interface FocusedPage {
  generation?: number
  destroyed?: boolean
  lastResolvedRoute?: { name?: string } | null
}

/**
 * Where a record made from the application frame opens. The frame owns no page,
 * so the create stops (`current`) when the page that was focused is gone. A
 * Work stays open in its tab and the new record opens in front of it.
 */
export function recordOpener(): { generation?: number; current: () => boolean; open: (hash: string) => void } {
  const page = window.prksGetFocusedTabContext?.() as FocusedPage | null | undefined
  const generation = page?.generation
  const reading = page?.lastResolvedRoute?.name === 'work'
  return {
    generation,
    current: () => window.prksGetFocusedTabContext?.() === page && !page?.destroyed && page?.generation === generation,
    open: (hash) => {
      if (reading) window.prksNavigate?.(hash, { target: 'new-tab', activate: true })
      else window.prksNavigate?.(hash)
    },
  }
}

export async function createNamedRecord(kind: NamedRecordKind): Promise<void> {
  if (window.prksIsModalConfirmOpen?.()) return
  const { generation, current, open } = recordOpener()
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
