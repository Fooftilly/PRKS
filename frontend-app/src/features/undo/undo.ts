import { reactive, readonly } from 'vue'
import { t } from '../../i18n'
import {
  queuedValue, readScope, sameValue, writeBack,
  type ChangeKind, type ChangeScope, type ChangeStep, type ChangeValue, type Observed, type QueuedOperation,
} from './families'

/** One thing the user did, whatever number of records it changed. */
export interface Change {
  /** What changed, as a sentence without a full stop. */
  readonly text: string
  /** The part of `text` to stress. */
  readonly target?: string
  readonly steps: readonly ChangeStep[]
}

/** The change still waits for its own save longer than this: the user can try again. */
const SAVE_WAIT_MS = 10_000

const state = reactive({
  /** Moves with each message, also with an equal text. */
  shown: 0,
  text: '',
  target: '',
  undoable: false,
  busy: false,
})
export const message = readonly(state)

let last: Change | null = null
/** The queued operations of the last undo, and how many of its records stay as they are. */
let sent = new Set<string>()
let kept = 0

function show(text: string, options: { target?: string; undoable?: boolean; busy?: boolean } = {}): void {
  state.shown += 1
  state.text = text
  state.target = options.target ?? ''
  state.undoable = !!options.undoable
  state.busy = !!options.busy
}

export function hideMessage(): void {
  if (!state.busy) state.text = ''
}

async function queue(): Promise<QueuedOperation[]> {
  const rows = await window.prksSync?.store?.listOperations?.()
  return Array.isArray(rows) ? rows as QueuedOperation[] : []
}

/** The value the user saw before a change: one that still waits to be sent, or `held`. */
export async function valueBefore(scope: ChangeScope, held: ChangeValue): Promise<ChangeValue> {
  const queued = queuedValue(scope, await queue())
  return queued === undefined ? held : queued
}

/** Tells what the user just changed and offers Undo. It replaces the change before it. */
export function showChange(change: Change): void {
  const steps = change.steps.filter((step) => !sameValue(step.before, step.after))
  if (!steps.length || state.busy) return
  last = { ...change, steps }
  show(change.text, { target: change.target, undoable: true })
}

export function canUndo(): boolean {
  return last !== null && !state.busy
}

function isBusyScope(error: unknown): boolean {
  return (error as { prksLocalStoreCode?: unknown } | null)?.prksLocalStoreCode === 'scope_busy'
}

/** Resolves with the next answer of the server to any change, or after `ms`. */
function nextSyncEvent(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const off: (() => void)[] = []
    const done = (): void => {
      off.forEach((stop) => stop())
      resolve()
    }
    const timer = setTimeout(done, ms)
    off.push(() => clearTimeout(timer))
    const stop = window.prksSync?.subscribe?.(done)
    if (stop) off.push(stop)
  })
}

type Outcome = 'done' | 'kept' | 'busy' | 'unavailable'

async function undoStep(step: ChangeStep, first: readonly QueuedOperation[], deadline: number): Promise<Outcome> {
  let operations = first
  for (;;) {
    const queued = queuedValue(step, operations)
    let observed: Observed | null
    if (step.revision === undefined) observed = await readScope(step, operations)
    // The change itself went past the queue, so one in it is newer.
    else if (queued !== undefined) return 'kept'
    else observed = { value: step.after, revision: step.revision }
    if (!observed) return 'unavailable'
    if (!sameValue(queued === undefined ? observed.value : queued, step.after)) return 'kept'
    try {
      const written = await writeBack(step, observed)
      for (const row of Array.isArray(written) ? written : [written]) {
        const id = (row as { op_id?: unknown } | null | undefined)?.op_id
        if (typeof id === 'string') sent.add(id)
      }
      return 'done'
    } catch (error) {
      const left = deadline - Date.now()
      if (!isBusyScope(error)) throw error
      if (left <= 0) return 'busy'
    }
    await nextSyncEvent(Math.max(0, deadline - Date.now()))
    operations = await queue()
  }
}

/** A file that comes back to a Playlist lands at its end: once it is there, the order is restored too. */
async function restoreOrder(step: ChangeStep, opIds: ReadonlySet<string>): Promise<void> {
  const playlist = typeof step.before === 'string' ? step.before : ''
  const order = step.order
  if (!playlist || !order?.length) return
  const stop = window.prksSync?.subscribe?.((event) => {
    const op = (event as { acknowledged?: unknown; op?: QueuedOperation } | undefined)
    if (!op?.acknowledged || !op.op || !opIds.has(op.op.op_id)) return
    stop?.()
    void (async () => {
      const observed = await readScope({ kind: 'order', id: playlist }, await queue())
      if (!observed || !Array.isArray(observed.value)) return
      const now = observed.value as readonly string[]
      const wanted = [...order.filter((id) => now.includes(id)), ...now.filter((id) => !order.includes(id))]
      if (sameValue(now, wanted)) return
      await writeBack({ kind: 'order', id: playlist, before: wanted, after: now }, observed)
      window.prksSync?.changed?.()
      window.prksRepaintAfterUndo?.()
    })().catch(() => undefined)
  })
}

/** Takes back the last change with new changes, also offline. Newer changes stay. */
export async function undoLast(): Promise<void> {
  const change = last
  if (!change || state.busy) return
  last = null
  sent = new Set()
  kept = 0
  show(t('undo.working'), { busy: true })
  const left: ChangeStep[] = []
  let outcome: Outcome = 'done'
  try {
    const operations = await queue()
    const deadline = Date.now() + SAVE_WAIT_MS
    for (const step of change.steps) {
      let result: Outcome
      try {
        result = await undoStep(step, operations, deadline)
      } catch {
        result = 'unavailable'
      }
      if (result === 'kept') kept += 1
      else if (result !== 'done') {
        left.push(step)
        outcome = result
      } else if (step.kind === 'playlist') void restoreOrder(step, new Set(sent))
    }
    window.prksSync?.changed?.()
    for (const kind of ['folder', 'playlist'] satisfies ChangeKind[]) {
      for (const step of change.steps) if (step.kind === kind) window.prksShowPendingWorkPlacement?.(step.id, kind)
    }
    window.prksRepaintAfterUndo?.()
  } finally {
    state.busy = false
  }
  if (left.length) {
    last = { ...change, steps: left }
    show(t(outcome === 'busy' ? 'undo.busy' : 'undo.unavailable'), { undoable: true })
  } else showResult(change)
}

let finished: Change | null = null

function showResult(change: Change): void {
  finished = change
  if (kept) show(t('undo.kept', { count: kept }))
  else show(t('undo.done', { change: change.text }))
}

/** The server kept a newer value: it stays, and the user learns it. */
function onSyncEvent(event: unknown): void {
  const refused = (event as { undoRefused?: { op_id?: unknown } } | undefined)?.undoRefused
  if (!refused || !sent.delete(String(refused.op_id))) return
  kept += 1
  window.prksRepaintAfterUndo?.()
  if (!state.busy && !last && finished) showResult(finished)
}

export function registerUndo(target: Window): () => void {
  target.prksShowChange = showChange
  target.prksValueBeforeChange = valueBefore
  const stop = target.prksSync?.subscribe?.(onSyncEvent)
  return () => {
    stop?.()
    last = null
    finished = null
    sent = new Set()
    state.text = ''
    state.busy = false
  }
}
