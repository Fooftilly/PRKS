/* Contracts shared by the classic durable runtime: local-store.js owns the
 * operation rows, sync-runtime.js sends them, and the family handlers in the
 * *-state.js scripts read the server's answers. Checked by
 * tsconfig.classic-sync.json. */

type PrksSyncStatus = 'pending' | 'syncing' | 'acknowledged' | 'conflict' | 'failed'

/** A parsed JSON answer or message. Any non-null JSON value is safe to read
 * a property from, so it is read as a record. */
type PrksSyncAnswer = { readonly [key: string]: unknown }

/** One durable operation row of `prks-local-v2:<scope>`. */
interface PrksSyncOperation {
  readonly op_id: string
  readonly device_id: string
  readonly operation: string
  readonly entity_type: string
  readonly entity_id: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly base_revision: number | null
  readonly occurred_at: string
  readonly created_at: string
  readonly sequence: number
  readonly depends_on: readonly string[]
  readonly library_epoch: string
  readonly status: PrksSyncStatus
  readonly attempt_count: number
  readonly last_attempt_at: string | null
  readonly last_error: string | null
  readonly acknowledged_at: string | null
  readonly server_revision: number | null
  /** What the page knew when it queued the operation; each reader checks the fields it uses. */
  readonly local_context?: Readonly<Record<string, unknown>>
  /** Why a conflict or a consumed refusal settled; absent after a success. */
  readonly server_result?: PrksSyncAnswer | null
  /** The sender that claimed a syncing row without Web Locks, and until when. */
  readonly claim_owner?: string
  readonly claim_until?: number
}

/** The state a claim must restore when connectivity closes before dispatch. */
interface PrksSyncClaimSnapshot {
  readonly op_id: string
  readonly status: PrksSyncStatus
  readonly attempt_count: number
  readonly last_attempt_at: string | null
  readonly sequence: number
  readonly created_at: string
}

/** The mutable sync fields `updateOperationSyncState` may write. */
interface PrksSyncStatePatch {
  readonly status?: PrksSyncStatus
  readonly attempt_count?: number
  /** Count one more attempt, at the store's clock. */
  readonly bump_attempt?: boolean
  readonly last_error?: string | null
  readonly server_result?: PrksSyncAnswer | null
  readonly server_revision?: unknown
}

/** Ordering evidence for a read or an operation (`readWatermark`). */
interface PrksSyncOrder {
  readonly scope: string
  readonly epoch: string
  readonly device: string
  readonly sequence: number
}

/** The local-store methods the sync runtime calls. Test fakes may leave out
 * the optional ones. */
interface PrksSyncStore {
  listOperations(): Promise<PrksSyncOperation[]>
  /** Resolves null when a leased `claim` is no longer held. */
  updateOperationSyncState(
    opId: string,
    patch: PrksSyncStatePatch,
    claim?: PrksSyncOperation,
  ): Promise<unknown>
  claimOperation(
    opId: string,
    lease?: { readonly owner: string; readonly until: number },
  ): Promise<PrksSyncOperation | null>
  releaseClaimBeforeDispatch(claimed: PrksSyncOperation, before: PrksSyncClaimSnapshot): Promise<boolean>
  holdsClaim(claim: PrksSyncOperation): Promise<boolean>
  /** Resolves the live lease deadline, or null once the row is pending again. */
  recoverLapsedClaim(opId: string, at: number): Promise<number | null>
  deleteAcknowledgedOperation(opId: string): Promise<unknown>
  /** Resolves the op ids it marked. */
  markDependentsFailed(opId: string): Promise<string[]>
  /** Resolves the number of operations moved to review. */
  advanceEpoch?(epoch: string): Promise<number>
  /** The account is a Reader: resolves the number of changes taken out of the queue. */
  holdForRole?(): Promise<number>
  resolveConflict?(
    opId: string,
    apply: boolean,
    beforeDiscard?: (row: PrksSyncOperation) => void,
  ): Promise<unknown>
  onConflictsChanged?(fn: () => void): () => void
  onHeldChanged?(fn: () => void): () => void
}

/** The page's local store, as sync-runtime.js publishes it. */
interface PrksPageLocalStore extends PrksSyncStore {
  stats(): Promise<object>
  getOrCreateDeviceId(): Promise<string>
  readWatermark(): Promise<PrksSyncOrder | null>
  operationOrder(op: PrksSyncOperation | null | undefined): PrksSyncOrder | null
  recordMergeRepair(repair: unknown): Promise<unknown>
  listMergeRepairs(): Promise<unknown>
  clearMergeRepair(repair: unknown): Promise<unknown>
}

/** What a family makes of a terminal answer. */
interface PrksSyncDisposition {
  /** A bounded structured result the user resolves. */
  readonly conflict?: PrksSyncAnswer
  /** A code for an outcome with no resolution worth offering. */
  readonly discard?: unknown
}

/** One operation family's meaning of the server's answers. */
interface PrksSyncHandler {
  /** Is this a well-formed answer for this operation? */
  isResult(data: PrksSyncAnswer, op: PrksSyncOperation): boolean
  /** Applies an acknowledgement to the disposable cache; false keeps the row. */
  reconcile(data: PrksSyncAnswer, op: PrksSyncOperation): boolean | Promise<boolean>
  terminal(data: PrksSyncAnswer, op: PrksSyncOperation): PrksSyncDisposition | null | undefined
  /** Any conflict means the operation's dependents can never succeed. */
  readonly failDependentsOnConflict?: boolean
  /** A read-only ordering barrier beyond successful dependencies. */
  readyToSend?(op: PrksSyncOperation, byId: ReadonlyMap<string, PrksSyncOperation>): boolean
}

/** An event browser-scope.js announces to its subscribers. */
interface PrksScopeEvent {
  /** 'epoch', 'retired', 'role', 'auth-mode', 'signed-out' or 'signed-in'. */
  readonly type?: string
  readonly reason?: string
  readonly epoch?: string
  readonly authMode?: string
  readonly role?: string
  readonly lastAnswerAt?: number
}

/** The signed-in scope (browser-scope.js). */
interface PrksBrowserScope {
  /** The page's scope, or null. */
  resolve(): Promise<unknown>
  /** 'same', 'unreachable', 'unbound', 'signed_out' or a retired reason. */
  verify(): Promise<string>
  isRetired(): boolean
  retiredReason(): string | null
  latestEpoch(): string | null
  readOnly(): boolean
  pageEpoch(): string | null
  subscribe(fn: (event: PrksScopeEvent) => void): unknown
  dbName(kind: string): Promise<string | null>
}

/** The scope reads the sync runtime makes. Node tests leave out the optional ones. */
type PrksSyncSession = Pick<PrksBrowserScope, 'resolve' | 'verify' | 'isRetired'> &
  Partial<Pick<PrksBrowserScope, 'retiredReason' | 'latestEpoch' | 'readOnly' | 'subscribe'>>

/** What one tab tells the other tabs of its scope. */
interface PrksSyncRelayEvent {
  readonly acknowledged?: PrksSyncAnswer
  readonly operation?: string
  readonly op?: PrksSyncOperation
  readonly conflicted?: boolean
  /** An undo the server refused: a newer change stays. */
  readonly undoRefused?: PrksSyncOperation
  readonly heldChanged?: boolean
}

interface PrksSyncRelay {
  post(event: PrksSyncRelayEvent): void
  subscribe(fn: (event: PrksSyncRelayEvent | undefined) => void): void
}

/** What the runtime announces to its subscribers. */
interface PrksSyncEvent extends PrksSyncRelayEvent {
  readonly held?: string | null
  readonly relayed?: PrksSyncRelayEvent
  readonly refused?: PrksSyncOperation
  /** The number of operations moved to review by a newer Library epoch. */
  readonly restored?: number
  /** The number of changes that left the queue because the account is a Reader. */
  readonly roleHeld?: number
  /** The changes kept outside the queue are others now. */
  readonly heldChanged?: boolean
}

/** The part of a fetch Response the runtime reads. */
interface PrksSyncResponse {
  readonly status: number
  readonly ok: boolean
  json(): Promise<unknown>
}

/** The ids of a merged refusal: `<kind>_id` and `target_<kind>_id`. */
type PrksMergedIds = Readonly<Record<string, string>>

interface PrksSyncRuntimeDeps {
  readonly store: PrksSyncStore
  readonly handlers?: Readonly<Record<string, PrksSyncHandler>>
  /** Operations that may pass an earlier one of another entity while it waits for a retry. */
  readonly independent?: ReadonlySet<string>
  online(): boolean
  request(url: string, init: RequestInit, policy?: { bodySignal: AbortSignal }): Promise<PrksSyncResponse>
  readonly session?: PrksSyncSession | null
  readonly relay?: PrksSyncRelay | null
  /** Runs `fn` while this runtime holds the sender lock; skips it otherwise. */
  readonly lock?: ((fn: () => Promise<void>) => Promise<unknown>) | null
  readonly now?: () => number
  /** Stales what a discarded operation covered; throws to keep the row. */
  readonly discardOperation?: (op: PrksSyncOperation) => void
  /** Stales the cache for a merged refusal; false keeps the row. */
  readonly reconcileWorkMerged?: (ids: PrksMergedIds, op: PrksSyncOperation) => boolean | Promise<boolean>
  readonly reconcilePersonMerged?: (ids: PrksMergedIds, op: PrksSyncOperation) => boolean | Promise<boolean>
}

/** apply: queue the intent again; discard: stale and drop it; adopted: the
 * caller reconciled the server's answer already. */
type PrksConflictChoice = 'apply' | 'discard' | 'adopted'

interface PrksSyncRuntime {
  wake(): Promise<void>
  settled(timeoutMs?: number): Promise<void>
  subscribe(fn: (event: PrksSyncEvent) => void): () => boolean
  readonly store: PrksSyncStore
  /** Replaces or removes a refused operation; a discard stales its cache first. */
  resolveConflict(op: PrksSyncOperation, choice: PrksConflictChoice): Promise<void>
  changed(): void
  stop(): void
  discarded(): { operation: string; entity_id: string; code: string }[]
  held(): string | null
}

/** The scope reads the cross-tab relay makes. */
type PrksAckRelayScope = Pick<PrksBrowserScope, 'dbName'> & Partial<Pick<PrksBrowserScope, 'pageEpoch'>>

/** A relay message between the tabs of one scope: its database, the Library
 * epoch it was made under, and the event. */
interface PrksSyncRelayMessage {
  readonly db?: string | null
  readonly epoch?: string | null
  readonly event?: PrksSyncRelayEvent
}
