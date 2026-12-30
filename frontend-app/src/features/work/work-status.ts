import { workStatusLabel } from '../../domain/labels'
import { isWorkStatus, type WorkStatus } from '../../domain/work-status'
import { t } from '../../i18n'
import { saveValue } from '../undo/save'
import { queue, showChange, showMessage } from '../undo/undo'

function storeCode(error: unknown): unknown {
  return (error as { prksLocalStoreCode?: unknown } | null)?.prksLocalStoreCode
}

/** Where the user chose a status. */
export interface StatusPlace {
  /** False once the user left the file. */
  readonly live: () => boolean
  /** The statuses it showed when the user chose, and shows now. */
  readonly shown: () => readonly string[]
}

let latest: Promise<unknown> = Promise.resolve()

/**
 * Saves the status of a file at once, also offline, and offers Undo. False: nothing was saved, and a message says so.
 * Choices are saved one after the other. A choice is finished when it is made, so it is saved, or its failure is
 * said, also after the user left the file; only the message with Undo stays away then, so that it replaces no newer one.
 */
export function setWorkStatus(workId: string, status: WorkStatus, place: StatusPlace): Promise<boolean> {
  const saved = latest.then(() => save(workId, status, place))
  latest = saved
  return saved
}

async function save(workId: string, status: WorkStatus, { live, shown }: StatusPlace): Promise<boolean> {
  try {
    let found = ''
    const step = await saveValue({ kind: 'status', id: workId }, status, {
      accepts: (observed) => shown().includes(found = String(observed.value)),
    })
    if (step === 'moved') {
      showMessage(t('work.panel.statusMoved'))
      window.prksShowWorkFieldValue?.(workId, 'status', found)
      return false
    }
    if (step === 'same' || !live()) return true
    const target = workStatusLabel(status)
    showChange({ text: t('undo.change.status', { count: 1, target }), target, steps: [step] })
    return true
  } catch (error) {
    showMessage(storeCode(error) === 'scope_busy' ? t('sync.metadataEditor.stillSyncing') : t('work.panel.statusFailed'))
    return false
  }
}

/** Keeps what a save is measured against on this device, so that the first choice also works offline. */
export async function keepStatusBase(workId: string): Promise<void> {
  // The server does not know a file whose creation still waits here.
  if ((await queue()).some((op) => op.operation === 'CREATE_WORK' && op.entity_id === workId)) return
  await window.prksReadWorkMetadataState?.(workId).catch(() => undefined)
}

export function registerWorkStatus(target: Window): void {
  target.prksSetWorkStatus = (workId, status, place) => isWorkStatus(status) ? setWorkStatus(workId, status, place) : Promise.resolve(false)
}
