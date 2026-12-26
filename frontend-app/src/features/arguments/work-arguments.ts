import { onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import { useConnected } from '../projects/connected'
import { acceptArgumentIndexItems } from './projection'
import type { ArgumentIndexItem } from './types'

interface QueuedOperation {
  readonly op_id?: unknown
  readonly operation?: unknown
  readonly status?: unknown
  readonly payload?: unknown
}

/** Operations that change which Arguments cite a Work, or what their rows say. */
const CHANGES_ROWS = /ARGUMENT|POSITION/

function changesRows(operation: unknown): boolean {
  return typeof operation === 'string' && CHANGES_ROWS.test(operation)
}

function acknowledgedOperation(event: unknown): unknown {
  const own = event as { acknowledged?: unknown; operation?: unknown; relayed?: typeof own } | undefined
  const ack = own?.relayed ?? own
  return ack?.acknowledged ? ack.operation : null
}

async function queuedChanges(): Promise<string> {
  // Without a readable queue the acknowledged rows still show.
  const rows = await window.prksSync?.store?.listOperations?.().catch(() => [])
  return (Array.isArray(rows) ? (rows as QueuedOperation[]) : [])
    .filter((row) => changesRows(row.operation))
    // A later edit can replace the payload of a queued row in place.
    .map((row) => `${row.op_id} ${row.status} ${JSON.stringify(row.payload)}`)
    .join('\n')
}

/** The Arguments and Stances that cite a Work: undefined until read, null without a list on this device. */
export function useWorkArguments(workId: () => string): Ref<readonly ArgumentIndexItem[] | null | undefined> {
  const items = ref<readonly ArgumentIndexItem[] | null>()
  let turn = 0
  let seen = ''
  let stop: (() => void) | undefined

  async function read(): Promise<void> {
    const mine = ++turn
    // Before the rows: a later change then differs from it.
    seen = await queuedChanges()
    const rows = await window.prksArgumentsCitingWork?.(workId()).catch(() => null)
    if (mine === turn) items.value = rows ? acceptArgumentIndexItems(rows) : null
  }

  async function follow(event: unknown): Promise<void> {
    if (changesRows(acknowledgedOperation(event)) || await queuedChanges() !== seen) await read()
  }

  useConnected(() => void read())
  onMounted(() => {
    stop = window.prksSync?.subscribe?.((event) => void follow(event))
    void read()
  })
  watch(workId, () => {
    items.value = undefined
    void read()
  })
  onBeforeUnmount(() => {
    turn += 1
    stop?.()
  })
  return items
}
