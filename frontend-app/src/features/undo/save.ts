import { queuedChange, readScope, writeBack, type ChangeScope, type ChangeStep, type ChangeValue, type Observed, type QueuedOperation } from './families'
import { queue } from './undo'

/**
 * Saves the value that the user chose at once, also offline, and answers the step for the message with Undo.
 * 'same': the value was there already. 'moved': `accepts` refused the value that is saved now.
 */
export async function saveValue(
  scope: ChangeScope,
  after: ChangeValue,
  { context, accepts = () => true }: { context?: unknown; accepts?: (observed: Observed) => boolean } = {},
): Promise<ChangeStep | 'same' | 'moved'> {
  for (;;) {
    const saved = await attempt(scope, after, context, accepts)
    if (saved !== 'again') return saved
  }
}

/** 'again': the waiting change was sent or replaced since this began, so what was read can be old. */
async function attempt(
  scope: ChangeScope, after: ChangeValue, context: unknown, accepts: (observed: Observed) => boolean,
): Promise<ChangeStep | 'same' | 'moved' | 'again'> {
  const waiting = queuedChange(scope, await queue())
  const holds = (operations: readonly QueuedOperation[]): boolean =>
    queuedChange(scope, operations)?.op.op_id === waiting?.op.op_id
  const observed = await readScope(scope, [])
  if (!holds(await queue())) return 'again'
  if (!observed) throw new Error('The saved value is not known.')
  const before = waiting ? waiting.value : observed.value
  if (!waiting && !accepts(observed)) return 'moved'
  if (before === after) return 'same'
  // A waiting change keeps the base it was made on, so the server still reports a change of another device.
  const revision = Math.min(observed.revision, waiting?.op.base_revision ?? observed.revision)
  let saved: unknown
  try {
    saved = await writeBack({ ...scope, before: after, after: before, context }, { ...observed, revision }, { holds, ordinary: true })
  } catch (error) {
    if ((error as { prksLocalStoreCode?: unknown } | null)?.prksLocalStoreCode === 'superseded') return 'again'
    throw error
  }
  window.prksSync?.changed?.()
  return { ...scope, before, waiting: !!waiting, after, revision, saved, context }
}
