import { reactive, readonly } from 'vue'
import { t } from '../../i18n'
import {
  queuedValue, readScope, sameScope, sameValue, scopeOf, writeBack,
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
  /** Why Undo could not finish. */
  note: '',
  undoable: false,
  busy: false,
})
export const message = readonly(state)

let last: Change | null = null

interface Answer {
  readonly step: ChangeScope
  readonly value: ChangeValue
  readonly revision: number
}
/** What the server answered to the latest changes of this browser, newest last. */
let answers: Answer[] = []
const MAX_ANSWERS = 200
/** The queued operations of the last undo, and how many of its records stay as they are. */
let sent = new Set<string>()
let kept = 0

function show(text: string, options: { target?: string; undoable?: boolean; note?: string } = {}): void {
  state.shown += 1
  state.text = text
  state.target = options.target ?? ''
  state.undoable = !!options.undoable
  state.note = options.note ?? ''
}

export function hideMessage(): void {
  if (!state.busy) state.text = ''
}

async function queue(): Promise<QueuedOperation[]> {
  return await window.prksDurableOperationsOrNone?.() as QueuedOperation[] | undefined ?? []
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

interface Acknowledged {
  readonly acknowledged: { readonly server_revision?: unknown; readonly changed?: unknown }
  readonly op: QueuedOperation
}

/** The answer in a sync event, also when another tab sent the change. */
function acknowledgedBy(event: unknown): Acknowledged | null {
  const heard = event as { relayed?: Partial<Acknowledged> } & Partial<Acknowledged> | undefined
  const answer = heard?.relayed ?? heard
  return answer?.acknowledged && answer.op ? answer as Acknowledged : null
}

function remember({ acknowledged, op }: Acknowledged): void {
  const step = scopeOf(op)
  const revision = acknowledged.server_revision
  if (!step || typeof revision !== 'number') return
  const value = queuedValue(step, [{ ...op, status: 'pending' }])
  if (value === undefined) return
  answers = [...answers.filter((one) => !sameScope(one.step, step)), { step, value, revision }].slice(-MAX_ANSWERS)
}

function answeredRevision(step: ChangeStep): number | undefined {
  const answer = answers.find((one) => sameScope(one.step, step))
  return answer && sameValue(answer.value, step.after) ? answer.revision : undefined
}

type Outcome = 'done' | 'kept' | 'busy' | 'unavailable'

async function undoStep(step: ChangeStep, first: readonly QueuedOperation[], deadline: number): Promise<Outcome> {
  let operations = first
  for (;;) {
    const queued = queuedValue(step, operations)
    // A bulk change went past the queue, so a change in the queue is newer.
    if (step.revision !== undefined && queued !== undefined) return 'kept'
    const revision = step.revision ?? (queued === undefined ? answeredRevision(step) : undefined)
    // The revision of the change itself: the server refuses the undo of a value that was set again since.
    const observed: Observed | null = revision === undefined
      ? await readScope(step, operations) : { value: step.after, revision }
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

/** `order` with `id` beside the file it followed in `before`, or in front of the one that followed it. */
function putBack(order: readonly string[], id: string, before: readonly string[]): string[] {
  const rest = order.filter((one) => one !== id)
  const place = before.indexOf(id)
  const previous = before.slice(0, place).reverse().find((one) => rest.includes(one))
  const next = before.slice(place + 1).find((one) => rest.includes(one))
  const at = previous !== undefined ? rest.indexOf(previous) + 1 : next !== undefined ? rest.indexOf(next) : rest.length
  return [...rest.slice(0, at), id, ...rest.slice(at)]
}

/** A file that comes back to a Playlist lands at its end: once it is there, it moves to its old place. */
async function restoreOrder(step: ChangeStep, opIds: ReadonlySet<string>): Promise<void> {
  const playlist = typeof step.before === 'string' ? step.before : ''
  const order = step.order
  if (!playlist || !order?.includes(step.id)) return
  const stop = window.prksSync?.subscribe?.((event) => {
    const answer = acknowledgedBy(event)
    if (!answer || !opIds.has(answer.op.op_id)) return
    stop?.()
    void (async () => {
      const observed = await readScope({ kind: 'order', id: playlist }, await queue())
      if (!observed || !Array.isArray(observed.value)) return
      const now = observed.value as readonly string[]
      if (!now.includes(step.id)) return
      const wanted = putBack(now, step.id, order)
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
  state.busy = true
  if (!state.text) show(change.text, { target: change.target, undoable: true })
  state.note = ''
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
    show(change.text, {
      target: change.target, undoable: true, note: t(outcome === 'busy' ? 'undo.busy' : 'undo.unavailable'),
    })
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
  const answer = acknowledgedBy(event)
  if (answer) remember(answer)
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
    answers = []
    state.text = ''
    state.busy = false
  }
}
