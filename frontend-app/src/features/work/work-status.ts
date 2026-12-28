import { workStatusLabel } from '../../domain/labels'
import { isWorkStatus, type WorkStatus } from '../../domain/work-status'
import { t } from '../../i18n'
import { queuedChange, readScope, type ChangeScope, type QueuedOperation } from '../undo/families'
import { queue, showChange, showProblem } from '../undo/undo'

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

async function save(workId: string, status: WorkStatus, place: StatusPlace): Promise<boolean> {
  try {
    for (;;) {
      const saved = await attempt(workId, status, place)
      if (saved !== 'again') return saved
    }
  } catch (error) {
    showProblem(storeCode(error) === 'scope_busy' ? t('sync.metadataEditor.stillSyncing') : t('work.panel.statusFailed'))
    return false
  }
}

/** 'again': the waiting change of the status was sent or replaced since this began, so what was read can be old. */
async function attempt(workId: string, status: WorkStatus, { live, shown }: StatusPlace): Promise<boolean | 'again'> {
  const scope = { kind: 'status', id: workId } as const satisfies ChangeScope
  const waiting = queuedChange(scope, await queue())
  const holds = (operations: readonly QueuedOperation[]) => queuedChange(scope, operations)?.op.op_id === waiting?.op.op_id
  const observed = await readScope(scope, [])
  const settled = holds(await queue())
  if (!settled) return 'again'
  if (!observed) throw new Error('The saved status is not known.')
  const before = waiting ? waiting.value : observed.value
  if (!waiting && !shown().includes(String(observed.value))) {
    showProblem(t('work.panel.statusMoved'))
    window.prksShowWorkFieldValue?.(workId, 'status', String(observed.value))
    return false
  }
  if (before === status) return true
  const store = window.prksSync?.store
  if (!store?.saveWorkMetadataFields || !store.asUndo) throw new Error('The durable queue is not available.')
  // A waiting change keeps the base it was made on, so the server still reports a change of another device.
  const revision = Math.min(observed.revision, waiting?.op.base_revision ?? observed.revision)
  const write = store.saveWorkMetadataFields
  let saved: unknown
  try {
    saved = await store.asUndo(() => write(workId, { status }, { status: { ...observed, revision } }), { holds, ordinary: true })
  } catch (error) {
    if (storeCode(error) === 'superseded') return 'again'
    throw error
  }
  window.prksSync?.changed?.()
  if (!live()) return true
  const target = workStatusLabel(status)
  showChange({
    text: t('undo.change.status', { count: 1, target }), target,
    steps: [{ ...scope, before, waiting: !!waiting, after: status, revision, saved }],
  })
  return true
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
