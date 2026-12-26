import { t } from '../../i18n'
import { MutationObserver, type QueryClient } from '@tanstack/vue-query'
import { isAbortError, serverExplanation } from '../../api/http'
import {
  closeSavedViewCreate,
  createSavedView,
  deleteSavedView,
  getSavedView,
  listSavedViews,
  updateSavedView,
  type SavedView,
  type SavedViewInput,
} from '../../api/saved-views'
import { prksQueryClient, type PrksQueryMeta } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'

const OFFLINE_MESSAGE = (): string => t('savedViews.error.offline')

/** Every Saved View read reports its final failure under the classic source. */
export const SAVED_VIEWS_READ_META: PrksQueryMeta = { clientErrorSource: 'saved-views.fetch' }

/** The offline runtime refused a write and already told the user. Nothing was sent. */
export class SavedViewOfflineRefusal extends Error {
  readonly prksOfflineRefused = true

  constructor() {
    super('Requires a connection to PRKS.')
    this.name = 'SavedViewOfflineRefusal'
  }
}

/**
 * Saved View records as server state: the one owner of Saved View reads and
 * writes for every PRKS surface. The index route subscribes to the list
 * query; the classic coordinator, the shared modal, and the command palette
 * reach the same cache through `window.prksSavedViewRecords`.
 *
 * Reads always ask the server (`staleTime: 0`), the same freshness as before,
 * and concurrent reads of one key share a request. Writes are online-only
 * mutations without retry; every write that was sent invalidates the whole
 * Saved Views domain, failed or not, because a malformed or lost reply cannot
 * prove the server did not commit. Nothing is persisted or replayed.
 */
export interface SavedViewRecords {
  list(): Promise<SavedView[]>
  /**
   * `null` when the server has no such view. `signal` is the reader's
   * lifetime (a route's abort signal): when it aborts, this call rejects with
   * an AbortError, and the request itself is cancelled only if no other
   * reader of that view is still waiting on it.
   */
  get(viewId: string, signal?: AbortSignal): Promise<SavedView | null>
  /** `requestKey` names the create: sent again, it answers the first create. */
  create(input: SavedViewInput, requestKey: string): Promise<SavedView>
  /** Close a create whose answer was lost: the view it made, or null when it made none and never will. */
  closeCreate(requestKey: string): Promise<SavedView | null>
  update(viewId: string, input: SavedViewInput, baseRevision: number): Promise<SavedView>
  remove(viewId: string): Promise<void>
  /** {@link savedViewActionMessage}, for classic callers. */
  actionMessage(err: unknown, fallback: string): string
  /**
   * Call `listener` after every sent Saved View write has invalidated the
   * domain, from any surface. For imperative readers that hold a list outside
   * a query observer (the open command palette). Returns the unsubscribe.
   */
  onWrite(listener: () => void): () => void
  /**
   * Keep one painted record honest for as long as `signal` lives (a route's
   * abort signal). After each Saved View write from any surface it re-reads
   * `view`. If the server's record is no longer the one painted, because it
   * was renamed, redefined or deleted, or if it can no longer be read, it
   * calls `onChange` once and stops. An unchanged record stays quiet. When
   * `signal` aborts it stops listening and drops any re-read in flight.
   * Attaching also checks once when a write was sent after the request behind
   * `view` began, or was still unanswered then, so a write that landed before
   * the follow started is not missed.
   */
  follow(view: SavedView, signal: AbortSignal, onChange: () => void): void
}

/** Readers still waiting on each detail key, page-wide. */
const pendingReads = new Map<string, number>()

function abortError(): DOMException {
  return new DOMException('Saved View read aborted.', 'AbortError')
}

/** Page-wide: writes from any records instance reach every subscriber. */
const writeListeners = new Set<() => void>()

/** Page-wide count of writes sent, settled, and still unanswered. */
let writesSent = 0
let writesSettled = 0
let writesPending = 0

/**
 * Writes settled when the latest request for each Saved Views key began, per
 * QueryClient, since each client holds its own requests.
 */
const requestStartedAfter = new WeakMap<QueryClient, Map<string, number>>()

function requestStarts(queryClient: QueryClient): Map<string, number> {
  let starts = requestStartedAfter.get(queryClient)
  if (!starts) {
    starts = new Map()
    requestStartedAfter.set(queryClient, starts)
  }
  return starts
}

function slotOf(queryKey: readonly unknown[]): string {
  return JSON.stringify(queryKey)
}

/**
 * The list request, noting which writes had settled when it began. The index
 * query uses it too, so an imperative reader can tell whether a request it
 * joined could predate a write.
 */
export function fetchSavedViewList(queryClient: QueryClient, signal?: AbortSignal): Promise<SavedView[]> {
  requestStarts(queryClient).set(slotOf(prksQueryKeys.savedViews.list()), writesSettled)
  return listSavedViews(signal)
}

/**
 * Resolve a read that reflects every write settled before it was asked for.
 * `fetchQuery` joins a request already in flight; when that request began
 * before such a write, read once more.
 */
async function readAfterSettledWrites<T>(
  queryClient: QueryClient,
  slot: string,
  read: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const settled = writesSettled
  let value = await read()
  if ((requestStarts(queryClient).get(slot) ?? -1) < settled && !signal?.aborted) value = await read()
  return value
}

/**
 * When the request behind each record began: the writes sent by then, and
 * whether one was still unanswered. `follow` uses it to tell whether a write
 * could have landed after the server produced the painted record.
 */
const readEpochs = new WeakMap<SavedView, { sent: number; pending: boolean }>()

function notifyWrite(): void {
  for (const listener of [...writeListeners]) {
    try {
      listener()
    } catch {
      /* One reader's failure does not stop the others. */
    }
  }
}

/**
 * Text for a failed Saved View action: the server's refusal when it sent one,
 * the offline refusal, otherwise the action's own `fallback`.
 */
export function savedViewActionMessage(err: unknown, fallback: string): string {
  if (err instanceof SavedViewOfflineRefusal) return err.message
  return serverExplanation(err) || fallback
}

function guardOffline(): void {
  if (window.prksOfflineGuardMutation?.(OFFLINE_MESSAGE()) === true) throw new SavedViewOfflineRefusal()
}

/** `queryClient` defaults to the page's shared client, resolved on each call. */
export function savedViewRecords(queryClient?: QueryClient): SavedViewRecords {
  const client = () => queryClient ?? prksQueryClient()

  /** `guard` false: a close, which must reach PRKS whenever it can and tells the user nothing itself. */
  async function write<T>(run: () => Promise<T>, guard = true): Promise<T> {
    if (guard) guardOffline()
    const shared = client()
    writesSent += 1
    writesPending += 1
    // A mutation, not a bare call, so the client's mutation defaults (no
    // retry) and its transport-failure reporting apply.
    const mutation = new MutationObserver(shared, { mutationFn: run })
    try {
      return await mutation.mutate()
    } finally {
      writesPending -= 1
      writesSettled += 1
      mutation.reset()
      // Not awaited: a slow list read must not hold the write's outcome.
      void shared.invalidateQueries({ queryKey: prksQueryKeys.savedViews.all() })
      notifyWrite()
    }
  }

  const records: SavedViewRecords = {
    list() {
      const shared = client()
      const queryKey = prksQueryKeys.savedViews.list()
      return readAfterSettledWrites(shared, slotOf(queryKey), () =>
        shared.fetchQuery({
          queryKey,
          queryFn: ({ signal }) => fetchSavedViewList(shared, signal),
          staleTime: 0,
          meta: SAVED_VIEWS_READ_META,
        }),
      )
    },
    get(viewId, signal) {
      if (signal?.aborted) return Promise.reject(abortError())
      const shared = client()
      const queryKey = prksQueryKeys.savedViews.detail(viewId)
      const slot = slotOf(queryKey)
      pendingReads.set(slot, (pendingReads.get(slot) ?? 0) + 1)
      let held = true
      const release = (): boolean => {
        if (!held) return false
        held = false
        const left = (pendingReads.get(slot) ?? 1) - 1
        if (left > 0) pendingReads.set(slot, left)
        else pendingReads.delete(slot)
        return left <= 0
      }
      const read = readAfterSettledWrites(
        shared,
        slot,
        () =>
          shared.fetchQuery({
            queryKey,
            queryFn: async ({ signal: requestSignal }) => {
              requestStarts(shared).set(slot, writesSettled)
              const epoch = { sent: writesSent, pending: writesPending > 0 }
              const found = await getSavedView(viewId, requestSignal)
              if (found) readEpochs.set(found, epoch)
              return found
            },
            staleTime: 0,
            meta: SAVED_VIEWS_READ_META,
          }),
        signal,
      )
      if (!signal) return read.finally(release)
      return new Promise<SavedView | null>((resolve, reject) => {
        const onAbort = () => {
          // The last reader leaving stops the request and its retries.
          if (release()) void shared.cancelQueries({ queryKey, exact: true })
          reject(abortError())
        }
        signal.addEventListener('abort', onAbort, { once: true })
        read.then(resolve, reject).finally(() => {
          signal.removeEventListener('abort', onAbort)
          release()
        })
      })
    },
    create(input, requestKey) {
      return write(() => createSavedView(input, requestKey))
    },
    closeCreate(requestKey) {
      return write(() => closeSavedViewCreate(requestKey), false)
    },
    update(viewId, input, baseRevision) {
      return write(() => updateSavedView(viewId, input, baseRevision))
    },
    remove(viewId) {
      return write(() => deleteSavedView(viewId))
    },
    actionMessage: savedViewActionMessage,
    onWrite(listener) {
      writeListeners.add(listener)
      return () => {
        writeListeners.delete(listener)
      }
    },
    follow(view, signal, onChange) {
      if (signal.aborted) return
      const painted = JSON.stringify(view)
      let done = false
      let checking = false
      let again = false
      const stop = () => {
        if (done) return
        done = true
        unsubscribe()
        signal.removeEventListener('abort', stop)
      }
      // Writes that land while a re-read is in flight are folded into one
      // more re-read, so the last write is always checked.
      const check = async (): Promise<void> => {
        if (checking) {
          again = true
          return
        }
        checking = true
        try {
          do {
            again = false
            let changed: boolean
            try {
              changed = JSON.stringify(await records.get(view.id, signal)) !== painted
            } catch (err) {
              if (done || isAbortError(err)) return
              changed = true
            }
            if (done) return
            if (changed) {
              stop()
              onChange()
              return
            }
          } while (again)
        } finally {
          checking = false
        }
      }
      const unsubscribe = records.onWrite(() => {
        void check()
      })
      signal.addEventListener('abort', stop, { once: true })
      // A write that was sent while, or after, the server produced `view`
      // may already have landed. Check once now rather than wait for another.
      const epoch = readEpochs.get(view)
      if (!epoch || epoch.pending || epoch.sent !== writesSent) void check()
    },
  }
  return records
}
