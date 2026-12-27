import { workStatusLabel } from '../../domain/labels'
import { isWorkStatus, type WorkStatus } from '../../domain/work-status'
import { t } from '../../i18n'
import { readScope, type ChangeScope } from '../undo/families'
import { showChange, showProblem, valueBefore } from '../undo/undo'

function storeCode(error: unknown): unknown {
  return (error as { prksLocalStoreCode?: unknown } | null)?.prksLocalStoreCode
}

/**
 * Saves the status of a file at once, also offline, and offers Undo. False: nothing was saved, and a message says so.
 * Nothing happens once `live` answers false: the file left the place where the user chose.
 */
export async function setWorkStatus(workId: string, status: WorkStatus, live: () => boolean = () => true): Promise<boolean> {
  const scope = { kind: 'status', id: workId } as const satisfies ChangeScope
  try {
    const observed = await readScope(scope, [])
    if (!observed) throw new Error('The saved status is not known.')
    const held = await valueBefore(scope, observed.value)
    if (held.before === status || !live()) return true
    const save = window.prksSync?.store?.saveWorkMetadataFields
    if (!save) throw new Error('The durable queue is not available.')
    const saved = await save(workId, { status }, { status: observed })
    window.prksSync?.changed?.()
    const target = workStatusLabel(status)
    showChange({
      text: t('undo.change.status', { count: 1, target }), target,
      steps: [{ ...scope, ...held, after: status, revision: observed.revision, saved }],
    })
    return true
  } catch (error) {
    if (!live()) return false
    showProblem(storeCode(error) === 'scope_busy' ? t('sync.metadataEditor.stillSyncing') : t('work.panel.statusFailed'))
    return false
  }
}

/** Keeps what a save is measured against on this device, so that the first choice also works offline. */
export function keepStatusBase(workId: string): void {
  void window.prksReadWorkMetadataState?.(workId).catch(() => undefined)
}

export function registerWorkStatus(target: Window): void {
  target.prksSetWorkStatus = (workId, status, live) => isWorkStatus(status) ? setWorkStatus(workId, status, live) : Promise.resolve(false)
}
