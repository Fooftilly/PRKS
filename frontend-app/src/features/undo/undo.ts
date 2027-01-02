import { reactive, readonly } from 'vue'
import { t } from '../../i18n'
import { finishesFiles, shelfSentence } from './finished'
import {
  queuedChange, readScope, sameValue, savedOperation, stepAsMade, writeBack,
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

export interface MessageLink {
  readonly label: string
  readonly href: string
  /** The tab that opens it, while that tab is open. */
  readonly tabId?: string | undefined
}

/** The change still waits for its own save longer than this: the user can try again. */
const SAVE_WAIT_MS = 10_000
/** The answer can come between two looks at the queue. */
const RETRY_MS = 500
/** A change that left the queue without an answer for longer than this was taken out by another tab. */
const ANSWER_WAIT_MS = 2_000

const state = reactive({
  /** Moves with each message, also with an equal text. */
  shown: 0,
  text: '',
  target: '',
  /** Why Undo could not finish. */
  note: '',
  /** A page to open. */
  open: null as MessageLink | null,
  undoable: false,
  busy: false,
  /** The user finished files: the message has a picture. */
  finished: false,
  /** Better words for the same change can still come. */
  waits: false,
})
export const message = readonly(state)

interface Step extends ChangeStep {
  /** The operation that carries the change. */
  readonly op?: string
}
interface Undoable extends Change {
  readonly steps: readonly Step[]
  /** What is left of an undo that could not finish. */
  readonly rest?: boolean
}

let last: Undoable | null = null
/** A change that was made while an undo waited for the server. */
let newer: Undoable | null = null
/** The change that an undo takes back now. */
let running: Undoable | null = null

/** The revision the server gave each of the latest changes, or null when a change found its value already there. */
const answers = new Map<string, number | null>()
/** More than the files of one large change, whose first answers come before it is shown. */
const MAX_ANSWERS = 1000
/** The queued operations of the last undo, and how many of its records stay as they are. */
let sent = new Set<string>()
let kept = 0
/** Those that the server refused. They leave the queue as an accepted one does. */
const refused = new Set<string>()

function show(text: string, options: { target?: string; undoable?: boolean; note?: string; open?: MessageLink; finished?: boolean; waits?: boolean } = {}): void {
  state.shown += 1
  state.text = text
  state.target = options.target ?? ''
  state.undoable = !!options.undoable
  state.note = options.note ?? ''
  state.open = options.open ?? null
  state.finished = !!options.finished
  state.waits = !!options.waits
}

/** What was said while an undo ran, why something was not saved or what was made: it shows with the result of the undo. */
let problem = ''
let created: MessageLink | null = null

/** Says what Undo does not know, such as a copy, or why something was not saved. The change before it can still be undone with the keyboard. */
export function showMessage(text: string): void {
  if (state.busy) problem = text
  else show(text)
}

/** Says that a record was made while the page stays as it is. */
export function showCreated(text: string, target: string, open: MessageLink): void {
  if (state.busy) {
    problem = text
    created = open
  } else show(text, { target, open })
}

export function hideMessage(): void {
  if (!state.busy) state.text = ''
}

export async function queue(): Promise<QueuedOperation[]> {
  return await window.prksDurableOperationsOrNone?.() as QueuedOperation[] | undefined ?? []
}

/** The value the user saw before a change: one that still waits to be sent, or `held`. */
export async function valueBefore(
  scope: ChangeScope, held: ChangeValue,
): Promise<Pick<ChangeStep, 'before' | 'waiting' | 'place'>> {
  const queued = queuedChange(scope, await queue())
  if (!queued) return { before: held, waiting: false }
  const place = scope.kind === 'role' ? queued.op.payload.order_index : undefined
  return { before: queued.value, waiting: true, ...(typeof place === 'number' ? { place } : {}) }
}

/** Tells what the user just changed and offers Undo. It replaces the change before it. */
export function showChange(change: Change): void {
  const steps = change.steps.filter((step) => !sameValue(step.before, step.after))
    .map((step) => ({ ...step, saved: undefined, op: savedOperation(step, step.saved) }))
  if (steps.length) offer({ ...change, steps })
}

function offer(change: Undoable): void {
  if (state.busy) {
    newer = change
    return
  }
  last = change
  if (finishesFiles(change.steps)) void showFinished(change)
  else show(change.text, { target: change.target, undoable: true })
}

async function showFinished(change: Undoable): Promise<void> {
  show(change.text, { target: change.target, undoable: true, finished: true, waits: true })
  const mine = state.shown
  const shelf = await shelfSentence(change.steps)
  // An undo that runs shows its own result.
  if (state.shown !== mine || state.busy) return
  if (shelf && state.text) {
    state.text = shelf
    state.target = ''
  }
  state.waits = false
}

export function canUndo(): boolean {
  return last !== null && !state.busy
}

/** The queue moved on since it was read: a change is being sent, or another tab replaced it. */
function queueMoved(error: unknown): boolean {
  const code = (error as { prksLocalStoreCode?: unknown } | null)?.prksLocalStoreCode
  return code === 'scope_busy' || code === 'superseded' || code === 'prior_unknown'
}

/** The queue holds the same change of this scope as `operations`, or none as there. */
function sameQueue(scope: ChangeScope, operations: readonly QueuedOperation[]): (now: readonly QueuedOperation[]) => boolean {
  const read = queuedChange(scope, operations)?.op.op_id
  return (now) => queuedChange(scope, now)?.op.op_id === read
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
  readonly acknowledged: { readonly server_revision?: unknown; readonly changed?: unknown; readonly link_kept?: unknown }
  readonly op: QueuedOperation
}

function remember({ acknowledged, op }: Acknowledged): void {
  // The answer to a new link names no revision: it is the first one.
  const revision = acknowledged.server_revision ?? (op.operation === 'CREATE_PROJECT_LINK' ? 0 : undefined)
  if (typeof revision !== 'number') return
  answers.set(op.op_id, acknowledged.changed === false ? null : revision)
  if (answers.size <= MAX_ANSWERS) return
  const needed = new Set([last, newer, running].flatMap((change) => change?.steps.map((step) => step.op) ?? []))
  for (const id of answers.keys()) {
    if (needed.has(id)) continue
    answers.delete(id)
    return
  }
}

/**
 * What the undo of a step is measured against. The revision is the one of the
 * change itself, so the server refuses the undo of a value that was set again
 * since. 'wait': the change left the queue and its answer is on its way.
 */
async function baseOf(step: Step, operations: readonly QueuedOperation[]): Promise<Observed | 'kept' | 'wait' | 'unavailable'> {
  const queued = queuedChange(step, operations)
  if (queued) {
    if (queued.op.op_id !== step.op || !sameValue(queued.value, step.after)) return 'kept'
    const observed = await readScope(step, operations)
    if (observed) return observed
    // The read finds no base while the change itself is on its way to the server.
    const now = queuedChange(step, await queue())
    return now?.op.op_id === step.op && now.op.status === 'pending' ? 'unavailable' : 'wait'
  }
  if (!step.op) return step.revision === undefined ? 'unavailable' : { value: step.after, revision: step.revision }
  const revision = answers.get(step.op)
  if (revision === undefined) return 'wait'
  return revision === null ? 'kept' : { value: step.after, revision }
}

/**
 * The base of the waiting change of a step when the server has a newer value than the one it was made on.
 * 'wait': the change was sent since, so the newer value can be the change itself.
 */
async function overtaken(step: Step, base: Observed, operations: readonly QueuedOperation[]): Promise<number | null | 'wait'> {
  const made = queuedChange(step, operations)?.op.base_revision
  if (typeof made !== 'number' || base.revision <= made) return null
  const now = queuedChange(step, await queue())?.op
  return now?.op_id === step.op && now?.status === 'pending' && !now.attempt_count ? made : 'wait'
}

type Outcome = 'done' | 'kept' | 'busy' | 'unavailable'

/** What comes back is a change that the user made and that never reached the server. */
function neverSent(step: Step, observed: Observed): boolean {
  if (!step.waiting || sameValue(observed.value, step.before)) return false
  // Without an operation the change only took the waiting one out of the queue.
  return !step.op || !sameValue(observed.value, step.after)
}

async function undoStep(
  step: Step, first: readonly QueuedOperation[], deadline: number, wrote: (op: string) => void,
): Promise<Outcome> {
  let operations = first
  let gone = 0
  for (;;) {
    // The refusal counts for both parts of the change.
    if (step.prior && refused.has(step.prior)) return 'done'
    const base = await baseOf(step, operations)
    if (base === 'kept' || base === 'unavailable') return base
    if (base === 'wait' && !operations.some((op) => op.op_id === step.op)) {
      gone ||= Date.now()
      if (Date.now() - gone >= ANSWER_WAIT_MS) return 'kept'
    }
    const made = base === 'wait' ? base : await overtaken(step, base, operations)
    if (base !== 'wait' && made !== 'wait') {
      const holds = sameQueue(step, operations)
      try {
        if (made !== null && !step.waiting) {
          // Asking for the server's own value only takes the waiting change out of the queue.
          await writeBack({ ...step, before: base.value }, base, { holds })
          return 'kept'
        }
        const written = await writeBack(step.prior && answers.has(step.prior) ? { ...step, prior: undefined } : step, made === null ? base : { ...base, revision: made },
          { holds, order: placeIn(step), ordinary: neverSent(step, base) })
        for (const row of Array.isArray(written) ? written : [written]) {
          const id = (row as { op_id?: unknown } | null | undefined)?.op_id
          if (typeof id !== 'string') continue
          sent.add(id)
          wrote(id)
        }
        return 'done'
      } catch (error) {
        if (!queueMoved(error)) throw error
      }
    }
    if (deadline <= Date.now()) return 'busy'
    await nextSyncEvent(Math.min(RETRY_MS, Math.max(0, deadline - Date.now())))
    operations = await queue()
  }
}

/** As many neighbours on each side as the queue has room for. */
const NEIGHBOURS = 20

/** A file that comes back to a Playlist: itself with the files that were around it. */
function placeIn(step: Step): readonly string[] | undefined {
  const at = step.kind === 'playlist' && step.before ? step.order?.indexOf(step.id) ?? -1 : -1
  return at < 0 ? undefined : step.order?.slice(Math.max(0, at - NEIGHBOURS), at + NEIGHBOURS + 1)
}

/** A file that comes back to a Playlist lands at its end: once it is there, it moves to its old place. */
async function restoreOrder(op: QueuedOperation): Promise<void> {
  const order = op.local_context?.undo === true ? op.local_context.order : undefined
  const playlist = String(op.payload.playlist_id ?? '')
  if (!playlist || !Array.isArray(order)) return
  try {
    const scope = { kind: 'order', id: playlist } as const
    const operations = await queue()
    // An order that the user chose since and that still waits stays.
    if (queuedChange(scope, operations)) return
    const observed = await readScope(scope, operations)
    if (!observed || !Array.isArray(observed.value)) throw new Error('The order is not known.')
    const now = observed.value as readonly string[]
    if (!now.includes(op.entity_id)) return
    const wanted = window.prksPutPlaylistItemBack?.(now, op.entity_id, order.map(String)) ?? now
    if (sameValue(now, wanted)) return
    await writeBack({ ...scope, before: wanted, after: now }, observed, { holds: sameQueue(scope, operations) })
    window.prksSync?.changed?.()
    void window.prksRepaintAfterUndo?.()
  } catch {
    if (!state.busy && !last) show(t('undo.atEnd'))
  }
}

/** Another role is a new link, then the removal of the old one: the old one comes back first, so that the Person never loses both. */
function undoOrder(change: Undoable): readonly Step[] {
  return change.rest || change.steps[0]?.kind !== 'role' ? change.steps : [...change.steps].reverse()
}

/** Takes back the last change with new changes, also offline. Newer changes stay. */
export async function undoLast(): Promise<void> {
  const change = last
  if (!change || state.busy) return
  last = null
  running = change
  if (!change.rest) {
    refused.clear()
    sent = new Set()
    kept = 0
  }
  state.busy = true
  if (!state.text) show(change.text, { target: change.target, undoable: true })
  state.note = ''
  const left: Step[] = []
  let outcome: Outcome = 'done'
  try {
    // All at once: the steps of one Project share one read of it.
    const asMade = await Promise.all(change.steps.map((step) => stepAsMade(step).catch(() => null)))
    const operations = await queue()
    const deadline = Date.now() + SAVE_WAIT_MS
    let prior: string | undefined
    const made = new Map(change.steps.map((step, at) => [step, asMade[at]]))
    for (const each of undoOrder(change)) {
      const step = each.kind === 'role' && prior ? { ...each, prior } : each
      if (step.kind === 'role' && left.length) {
        left.push(step)
        continue
      }
      let result: Outcome
      try {
        result = made.get(each) === null ? 'unavailable'
          : made.get(each) ? await undoStep(step, operations, deadline, (op) => { prior = op }) : 'kept'
      } catch {
        result = 'unavailable'
      }
      if (result === 'kept') kept += 1
      else if (result !== 'done') {
        left.push(step)
        outcome = result
      }
    }
    window.prksSync?.changed?.()
    for (const kind of ['folder', 'playlist'] satisfies ChangeKind[]) {
      for (const step of change.steps) if (step.kind === kind) window.prksShowPendingWorkPlacement?.(step.id, kind)
    }
    void window.prksRepaintAfterUndo?.()
  } finally {
    running = null
    state.busy = false
  }
  if (newer) {
    const change = newer
    newer = null
    offer(change)
  } else if (left.length) {
    last = { ...change, steps: left, rest: true }
    show(change.text, {
      target: change.target, undoable: true, note: t(outcome === 'busy' ? 'undo.busy' : 'undo.unavailable'),
    })
  } else showResult(change)
  if (problem) state.note = [state.note, problem].filter(Boolean).join(' ')
  if (created) state.open = created
  problem = ''
  created = null
}

let finished: Change | null = null

function showResult(change: Change): void {
  finished = change
  if (kept) show(t('undo.kept', { count: kept }))
  else show(t('undo.done', { change: change.text }))
}

/** The server kept a newer value: it stays, and the user learns it. */
function onSyncEvent(event: unknown): void {
  const heard = event as Partial<Acknowledged> & {
    readonly relayed?: Partial<Acknowledged>; readonly undoRefused?: { readonly op_id?: unknown }
  } | undefined
  // The tab that sent a change gets the answer itself, the others get it relayed.
  const answer = heard?.relayed ?? heard
  if (answer?.acknowledged && answer.op) {
    remember(answer as Acknowledged)
    // A page that read the server and then the queue, with the answer between the two, still shows the value before the undo.
    if (answer.acknowledged.link_kept === true) stays(answer.op.op_id)
    else if (sent.delete(answer.op.op_id) && !sent.size) void window.prksRepaintAfterUndo?.()
  }
  // A file that was there already has the place that another device gave it.
  if (heard?.acknowledged?.changed === true && heard.op?.operation === 'SET_WORK_PLAYLIST') void restoreOrder(heard.op)
  if (!heard?.undoRefused) return
  const op = String(heard.undoRefused.op_id)
  refused.add(op)
  stays(op)
}

function stays(op: string): void {
  if (!sent.delete(op)) return
  kept += 1
  void window.prksRepaintAfterUndo?.()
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
    answers.clear()
    refused.clear()
    newer = null
    problem = ''
    created = null
    state.text = ''
    state.busy = false
  }
}
