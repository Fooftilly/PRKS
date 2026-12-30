import { t } from '../../i18n'
import { computed, shallowReactive, shallowRef, toValue, type MaybeRefOrGetter, type ShallowRef } from 'vue'
import { isCancelledError, useQuery, type QueryClient } from '@tanstack/vue-query'
import { isAbortError, PrksApiError } from '../../api/http'
import {
  getProject,
  listProjectReferences,
  listProjects,
  parseProjectDetail,
  parseProjectReference,
  parseProjectSummary,
  type LinkTargetType,
  type ProjectDetail,
  type ProjectReference,
  type ProjectSummary,
} from '../../api/projects'
import { prksQueryClient, type PrksQueryMeta } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'

const DETAIL_FRESH_MS = 2_000

export const PROJECTS_READ_META: PrksQueryMeta = { clientErrorSource: 'projects.fetch' }

/** The fields of a durable operation the Projects pages read. */
export interface ProjectOperation {
  readonly op_id: string
  readonly operation: string
  readonly entity_type: string
  readonly entity_id: string
  readonly status: string
  readonly sequence?: number
  readonly attempt_count?: number
  readonly payload?: Readonly<Record<string, unknown>> | null
  readonly server_result?: Readonly<Record<string, unknown>> | null
  readonly local_context?: Readonly<Record<string, unknown>> | null
}

/** The durable store's Research Project writers. Each answers the queued operation. */
export interface ProjectStore {
  createProject(fields: Record<string, unknown>): Promise<ProjectOperation>
  createProjectQuestion(projectId: string, fields: Record<string, unknown>): Promise<ProjectOperation>
  saveProjectRecord(
    kind: 'project' | 'question' | 'link',
    projectId: string,
    entityId: string,
    changes: Record<string, unknown>,
    baseRevision: number,
  ): Promise<ProjectOperation>
  moveProjectQuestion(
    projectId: string,
    questionId: string,
    afterQuestionId: string | null,
    kind: string | null,
  ): Promise<ProjectOperation>
  createProjectLink(
    projectId: string,
    link: Record<string, unknown>,
    context: Record<string, unknown>,
  ): Promise<ProjectOperation>
  /** The links of one choice. All are queued, or none. */
  createProjectLinks(
    projectId: string,
    links: readonly { link: Record<string, unknown>; context: Record<string, unknown> }[],
  ): Promise<ProjectOperation[]>
  /** The server moves a link only to a Passage that corrects the link's Passage. All are queued, or none. */
  moveProjectLinks(
    moves: readonly { project_id: string; link_id: string; passage_id: string; context: Record<string, unknown> }[],
  ): Promise<ProjectOperation[]>
  /** A capture and a Project-level link to it: both are queued, or neither. */
  createPassageWithProjectLink(
    capture: object,
    projectId: string,
    link: Record<string, unknown>,
    context: Record<string, unknown>,
  ): Promise<{ passage: ProjectOperation; link: ProjectOperation }>
  /** What a Save would store for one typed field; null when a Save would refuse it. */
  projectFieldReading(kind: 'project' | 'question' | 'link', field: string, value: unknown): string | null
  /** `null` when the record was never sent: its creation is cancelled instead. */
  deleteProjectRecord(
    kind: 'project' | 'question' | 'link',
    projectId: string,
    entityId: string,
    label: string,
    /** For a link: the server keeps one that has another revision. */
    base?: number,
  ): Promise<ProjectOperation | null>
  resolveConflict(opId: string, apply: boolean): Promise<unknown>
  /** A server read found no such Project: a creation that waits for its answer records it. */
  noteProjectReadAbsent?(projectId: string): Promise<boolean>
}

/** No copy of the record is on this device and the server did not answer. */
export class ProjectUnavailable extends Error {
  constructor() {
    super(t('projects.error.unavailable'))
    this.name = 'ProjectUnavailable'
  }
}

/** The durable store's explanation when it gave one, otherwise `fallback`. */
export function projectActionMessage(err: unknown, fallback: string): string {
  const refusal = err as { prksLocalStoreCode?: unknown; message?: unknown } | null
  return refusal && typeof refusal.prksLocalStoreCode === 'string' && typeof refusal.message === 'string' && refusal.message
    ? refusal.message
    : fallback
}

const operations = shallowRef<readonly ProjectOperation[]>([])
let operationReads = 0

/** The Research Project operations this device has not settled, in queue order. */
export function projectOperations(): Readonly<ShallowRef<readonly ProjectOperation[]>> {
  return operations
}

/** What the pending operations of each Project are, as text: equal text is an unchanged queue. */
function pendingByProject(rows: readonly ProjectOperation[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const row of rows) {
    const id = window.prksProjectIdOfOperation?.(row)
    if (id) out.set(id, (out.get(id) ?? '') + JSON.stringify(row) + '\n')
  }
  return out
}

let startingQueue: Promise<void> | null = null
/** Whether the newest read of the queue gave an answer. */
let queueRead = false
let queueFailed = false
/** Counts the Project changes sync reported in this tab or another. */
let referenceTurn = 0

function queueAnswered(changed: readonly string[]): void {
  const recovered = queueFailed
  queueRead = true
  queueFailed = false
  if (recovered || changed.length) for (const listener of [...changeListeners]) listener(changed)
}

function queueUnread(): void {
  queueRead = false
  queueFailed = true
}

/**
 * Reads the queue as the session finds it. Those operations are no change:
 * a restored tab reads nothing for an operation an earlier session left.
 */
function readStartingQueue(): Promise<void> {
  const read = window.prksProjectOperations
  if (typeof read !== 'function') return Promise.resolve()
  startingQueue ??= read().then(
    (rows) => {
      operations.value = rows
      queueAnswered([])
    },
    (err: unknown) => {
      startingQueue = null
      queueUnread()
      throw err
    },
  )
  return startingQueue
}

/**
 * Reads the durable queue again and tells the change listeners which Projects it changed. A newer
 * read wins: false when this read did not become the queue the page holds. A read that fails
 * leaves the queue as last read.
 */
export async function refreshProjectOperations(): Promise<boolean> {
  const read = window.prksProjectOperations
  if (typeof read !== 'function') return false
  if (!startingQueue) {
    return readStartingQueue().then(
      () => true,
      () => false,
    )
  }
  let rows: ProjectOperation[]
  let mine = 0
  try {
    await startingQueue
    mine = ++operationReads
    rows = await read()
    if (mine !== operationReads) return false
  } catch {
    if (mine === operationReads) queueUnread()
    return false
  }
  const before = pendingByProject(operations.value)
  const after = pendingByProject(rows)
  operations.value = rows
  queueAnswered([...new Set([...before.keys(), ...after.keys()])].filter((id) => before.get(id) !== after.get(id)))
  return true
}

/** Queue a refused change again on the server's revision, or discard it and what it staled. */
export function resolveProjectConflict(op: ProjectOperation, apply: boolean): Promise<void> {
  return projectWrite(async () => {
    const sync = window.prksSync
    if (typeof sync?.resolveConflict !== 'function') throw new Error(t('projects.error.save'))
    await sync.resolveConflict(op, apply ? 'apply' : 'discard')
  })
}

/**
 * Queue one Research Project change. The durable queue is the only write
 * path: the same operation is sent now when connected and later when not.
 */
export async function projectWrite<T>(run: (store: ProjectStore) => Promise<T>): Promise<T> {
  const sync = window.prksSync
  const store = sync?.store as Partial<ProjectStore> | undefined
  if (!sync || !store || typeof store.createProject !== 'function') throw new Error(t('projects.error.save'))
  // A queue that cannot be read fails the read after the write, as for any write.
  await readStartingQueue().catch(() => undefined)
  try {
    return await run(store as ProjectStore)
  } finally {
    await refreshProjectOperations()
    sync.changed?.()
  }
}

export function effectiveProjectDetail(
  detail: ProjectDetail | null,
  projectId: string,
  pending: readonly ProjectOperation[],
): ProjectDetail | null {
  const project = window.prksEffectiveProjectDetail
  return typeof project === 'function' ? project(detail, projectId, pending) : detail
}

let watchedClient: QueryClient | null = null
let mergeWatchedClient: QueryClient | null = null
let titleWatchedClient: QueryClient | null = null
/** Each Project's title as its last read gave it; null is a Project that is not there. */
const readTitles = new Map<string, string | null>()

/**
 * Read every Project again after a change elsewhere, such as a Work or Person
 * merge. Invalidation does not cancel a read that has no observer, and such a
 * read landing late would mark its old answer fresh.
 */
export async function refreshProjects(queryClient: QueryClient = prksQueryClient()): Promise<void> {
  await queryClient.cancelQueries({ queryKey: prksQueryKeys.projects.all() })
  await queryClient.invalidateQueries({ queryKey: prksQueryKeys.projects.all() })
}

interface Acknowledgement {
  acknowledged: Record<string, unknown>
  operation: string
  op?: ProjectOperation & { payload?: { field?: unknown } }
}

/** An ACK carries the server's reply as `acknowledged`; another tab's ACK arrives as `relayed`. */
function acknowledgementOf(event: unknown): Acknowledgement | null {
  if (!event || typeof event !== 'object') return null
  const record = event as { relayed?: unknown }
  const ack = (record.relayed && typeof record.relayed === 'object' ? record.relayed : event) as Partial<Acknowledgement>
  return ack.acknowledged && typeof ack.operation === 'string' ? (ack as Acknowledgement) : null
}

export function changesLinkTargets(event: unknown): boolean {
  const ack = acknowledgementOf(event)
  const changes = window.prksChangesProjectLinkTargets
  return !!ack && typeof changes === 'function' && changes({ operation: ack.operation, payload: ack.op?.payload })
}

/** Whether sync reports a Project change the server refused: the copy it was made on is out of date. */
function refusesProjectChange(event: unknown): boolean {
  const refused = event && typeof event === 'object' ? (event as { refused?: unknown }).refused : null
  return !!refused && typeof refused === 'object' && !!window.prksProjectIdOfOperation?.(refused)
}

/**
 * Put an acknowledged Project operation into the read copies before the queue
 * drops it, so the page never paints the Project without the change. A copy
 * that holds a newer revision keeps it. The page reads again after every
 * acknowledgement, so a change whose order is not proven still shows until then.
 */
function applyAcknowledged(queryClient: QueryClient, ack: Acknowledgement): boolean {
  const op = ack.op
  const projectId = op ? window.prksProjectIdOfOperation?.(op) : null
  const plan = window.prksPlanProjectAcknowledgement
  const planIndex = window.prksPlanProjectIndexAcknowledgement
  if (!op || !projectId || typeof plan !== 'function' || typeof planIndex !== 'function') return false
  let detail: ReturnType<typeof plan> | null = null
  queryClient.setQueryData<ProjectDetail | null>(prksQueryKeys.projects.detail(projectId), (held) => {
    if (held === undefined) return undefined
    detail = plan(held, op, ack.acknowledged, false)
    return detail.value
  })
  queryClient.setQueryData<ProjectSummary[]>(prksQueryKeys.projects.list(), (rows) =>
    rows ? planIndex(rows, op, ack.acknowledged, false, detail).value : undefined,
  )
  return true
}

/**
 * Keeps the Projects reads current, once per QueryClient: the pending
 * operations after every queue change, and every read after sync
 * acknowledges or refuses a Project change, or acknowledges a change to a
 * record a link names, in this tab or another, and after a merge another tab
 * made. The change listeners hear the Projects whose queue changed or whose
 * change the server acknowledged; an event of another family names none.
 * Every read of a Project tells the title listeners its title. A read that
 * gives another title than the read before, or finds the Project gone, is
 * also a change: a retry, a reconnect and a refresh name no operation.
 */
export function watchProjects(queryClient: QueryClient = prksQueryClient()): void {
  const sync = window.prksSync
  if (watchedClient !== queryClient && typeof sync?.subscribe === 'function') {
    watchedClient = queryClient
    startingQueue = null
    queueRead = false
    queueFailed = false
    sync.subscribe((event) => {
      const ack = acknowledgementOf(event)
      if ((ack?.op && window.prksProjectIdOfOperation?.(ack.op)) || changesLinkTargets(event) || refusesProjectChange(event)) {
        referenceTurn += 1
      }
      const mine = !!ack && applyAcknowledged(queryClient, ack)
      const projectId = mine && ack?.op ? window.prksProjectIdOfOperation?.(ack.op) : null
      void refreshProjectOperations()
        .then(() => (mine || refusesProjectChange(event) || changesLinkTargets(event) ? refreshProjects(queryClient) : undefined))
        .then(() => notifyChanged(projectId ? [projectId] : []))
    })
    void refreshProjectOperations()
  }
  const onMerged = window.prksOfflineOnMergeLearned
  if (mergeWatchedClient !== queryClient && typeof onMerged === 'function') {
    mergeWatchedClient = queryClient
    onMerged(() => void refreshProjects(queryClient))
  }
  if (titleWatchedClient !== queryClient) {
    titleWatchedClient = queryClient
    readTitles.clear()
    const [family, kind] = prksQueryKeys.projects.detail('')
    queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success') return
      const key = event.query.queryKey
      if (key.length !== 3 || key[0] !== family || key[1] !== kind || typeof key[2] !== 'string') return
      const read = event.query.state.data as ProjectDetail | null | undefined
      const id = key[2]
      const project = effectiveProjectDetail(read ?? null, id, operations.value)
      const title = project?.title ?? null
      const renamed = readTitles.has(id) && readTitles.get(id) !== title
      readTitles.set(id, title)
      // The listeners read through this cache: they run after it settled.
      queueMicrotask(() => {
        if (project) window.prksWorkspaceLookRecords?.('#/projects/', [project])
        for (const listener of [...titleListeners]) listener(id, title)
        if (renamed) notifyChanged([id])
      })
    })
  }
}

const changeListeners = new Set<(projectIds: readonly string[]) => void>()
const titleListeners = new Set<(projectId: string, title: string | null) => void>()

function notifyChanged(projectIds: readonly string[]): void {
  if (!projectIds.length) return
  for (const listener of [...changeListeners]) listener(projectIds)
}

/** The Project list has no answer from the server and no kept copy. */
export class ProjectCatalogUnavailable extends Error {
  /** The Projects that are known: the rest of the catalog is unknown. */
  readonly known: ProjectSummary[]

  constructor(known: ProjectSummary[]) {
    super('The Research Project list is not available.')
    this.name = 'ProjectCatalogUnavailable'
    this.known = known
  }
}

/** Research Project reads for callers outside the Projects pages, such as the command palette. */
export interface ProjectRecords {
  /**
   * The Projects with this device's pending changes. Without an answer from
   * the server it gives the copy this device kept. Without that copy it
   * rejects with `ProjectCatalogUnavailable`, which carries the Projects made
   * on this device. It also rejects while the pending changes cannot be read,
   * and then carries the Projects as read.
   */
  list(): Promise<ProjectSummary[]>
  /**
   * Calls `listener` with the Projects that changed in the queue or on the server. An empty list
   * says that the pending changes can be read again after a failed read. Returns the unsubscribe.
   */
  onChange(listener: (projectIds: readonly string[]) => void): () => void
  /** Calls `listener` with the title each read of a Project gives; null when the Project is gone. Returns the unsubscribe. */
  onTitle(listener: (projectId: string, title: string | null) => void): () => void
}

export function projectRecords(queryClient: QueryClient = prksQueryClient()): ProjectRecords {
  return {
    async list() {
      watchProjects(queryClient)
      await refreshProjectOperations()
      const project = window.prksEffectiveProjects
      const effective = (rows: ProjectSummary[]): ProjectSummary[] =>
        typeof project === 'function' ? project(rows, operations.value) : rows
      let rows: ProjectSummary[]
      try {
        rows = await queryClient.fetchQuery({
          queryKey: prksQueryKeys.projects.list(),
          queryFn: ({ signal }) => readProjects(signal),
          staleTime: 0,
          meta: PROJECTS_READ_META,
        })
      } catch {
        throw new ProjectCatalogUnavailable(effective([]))
      }
      // Only a queue that was read says what waits.
      if (!queueRead && typeof window.prksProjectOperations === 'function') throw new ProjectCatalogUnavailable(rows)
      return effective(rows)
    },
    onChange(listener) {
      watchProjects(queryClient)
      changeListeners.add(listener)
      return () => changeListeners.delete(listener)
    },
    onTitle(listener) {
      watchProjects(queryClient)
      titleListeners.add(listener)
      return () => titleListeners.delete(listener)
    },
  }
}

/**
 * Read one answer through the offline cache: the server when it answers, the
 * cached copy when it does not. A page without the offline runtime asks the
 * server. `null` is the server's not-found.
 */
async function cachedRead<T>(
  kind: string,
  id: string,
  path: string,
  parse: (value: unknown) => T,
  direct: () => Promise<T | null>,
  signal?: AbortSignal,
  domain?: string,
  /** Called when the server gave the answer. */
  fromServer?: () => void,
  fresh = false,
): Promise<T | null> {
  const read = window.prksOfflineReadEntity
  if (typeof read !== 'function') {
    const value = await direct()
    fromServer?.()
    return value
  }
  const validate = (value: unknown): boolean => {
    try {
      parse(value)
      return true
    } catch {
      return false
    }
  }
  const answer = await read(kind, id, path, {
    signal,
    preferCacheWhenOffline: true,
    validate,
    ...(domain ? { domain } : {}),
    ...(fresh ? { requestPolicy: { dedupe: false } } : {}),
  })
  if (answer.source === 'unavailable') throw new ProjectUnavailable()
  if (answer.source === 'server') fromServer?.()
  if (answer.value === null) {
    if (answer.source === 'server') {
      if (kind === 'project') {
        const store = window.prksSync?.store as Partial<ProjectStore> | undefined
        void store?.noteProjectReadAbsent?.(id).catch(() => undefined)
      }
    }
    return null
  }
  return parse(answer.value)
}

/** The offline domain a change to a linked record sweeps. */
const PROJECTS_DOMAIN = (): string => window.PRKS_OFFLINE_DOMAIN_PROJECTS ?? 'projects'

function parseList<T>(item: (entry: unknown) => T): (value: unknown) => T[] {
  return (value) => {
    if (!Array.isArray(value)) throw new PrksApiError('PRKS answered in an unexpected shape.', 200, 'invalid_response')
    return value.map(item)
  }
}

async function readProjects(signal?: AbortSignal): Promise<ProjectSummary[]> {
  const rows = await cachedRead(
    window.PRKS_PROJECT_INDEX_KIND ?? 'project-index',
    window.PRKS_PROJECT_INDEX_ID ?? 'all',
    '/api/projects',
    parseList(parseProjectSummary),
    () => listProjects(signal),
    signal,
  PROJECTS_DOMAIN(),
  )
  return rows ?? []
}

const serverDetails = shallowReactive(new Map<string, ProjectDetail>())
const detailReads = new Map<string, number>()

/** The Project as the server answered the newest read of this page; null when that read came from the cache, failed or was cancelled. */
export function projectServerRead(projectId: string): ProjectDetail | null {
  return serverDetails.get(projectId) ?? null
}

async function readProject(projectId: string, signal?: AbortSignal): Promise<ProjectDetail | null> {
  const mine = (detailReads.get(projectId) ?? 0) + 1
  detailReads.set(projectId, mine)
  serverDetails.delete(projectId)
  let answered = false
  const detail = await cachedRead(
    'project',
    projectId,
    `/api/projects/${encodeURIComponent(projectId)}`,
    parseProjectDetail,
    () => getProject(projectId, signal),
    signal,
    PROJECTS_DOMAIN(),
    () => (answered = true),
  )
  // A cancelled or older read can end after a newer one: its answer is no proof.
  if (detail && answered && !signal?.aborted && detailReads.get(projectId) === mine) serverDetails.set(projectId, detail)
  return detail
}

/** The Projects that link to one record. */
export async function readProjectReferences(
  targetType: LinkTargetType,
  targetId: string,
  signal?: AbortSignal,
): Promise<ProjectReference[]> {
  const rows = await cachedRead(
    'project-references',
    `${targetType}:${targetId}`,
    `/api/projects/references?type=${encodeURIComponent(targetType)}&id=${encodeURIComponent(targetId)}`,
    parseList(parseProjectReference),
    () => listProjectReferences(targetType, targetId, signal),
    signal,
    window.PRKS_OFFLINE_DOMAIN_PROJECT_REFERENCES ?? 'project-references',
  )
  return rows ?? []
}

/** The links to a Passage as this device shows them: the read answer with the pending changes applied. */
export async function passageLinks(passageId: string, unsent = false): Promise<ProjectReference[]> {
  watchProjects()
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // An unread queue would offer links already moved or deleted, or none at all.
    if (!(await readQueueNow())) throw new ProjectUnavailable()
    // A change that settles during the read can be in neither the answer nor the queue read after it.
    const turn = referenceTurn
    const before = waitingIds(operations.value)
    let rows: ProjectReference[]
    try {
      rows = await readProjectReferences('passage', passageId)
    } catch (error) {
      // A capture the server has not stored has no link but those this device sends.
      if (!unsent || !(error instanceof ProjectUnavailable)) throw error
      rows = []
    }
    if (!(await readQueueNow())) throw new ProjectUnavailable()
    const after = waitingIds(operations.value)
    if (turn === referenceTurn && [...before].every((id) => after.has(id))) {
      return effectiveProjectReferences(rows, 'passage', passageId, operations.value)
    }
  }
  throw new ProjectUnavailable()
}

/**
 * Queue the move of each chosen link to `passageId`, a Passage that corrects
 * the Passage the links name. Each move keeps the reference it moves, so the
 * correction lists it without a read of its Project.
 */
export async function moveLinksToCorrection(
  links: readonly ProjectReference[],
  passageId: string,
  context: Record<string, unknown>,
): Promise<void> {
  await projectWrite((store) => store.moveProjectLinks(links.map((link) => ({
    project_id: link.project_id, link_id: link.link_id, passage_id: passageId,
    context: {
      ...context,
      reference: {
        role: link.role, question_id: link.question_id, question_statement: link.question_statement,
        question_kind: link.question_kind, project_title: link.project_title, project_state: link.project_state,
      },
    },
  }))))
}

const REMOVALS = new Set(['DELETE_PROJECT', 'DELETE_PROJECT_QUESTION', 'DELETE_PROJECT_LINK'])

const isWaiting = (op: ProjectOperation): boolean => op.status !== 'conflict' && op.status !== 'acknowledged'

function waitingIds(rows: readonly ProjectOperation[]): Set<string> {
  return new Set(rows.filter(isWaiting).map((op) => op.op_id))
}

/**
 * How many Projects lose a link when the record is deleted, counting the
 * links this device still sends. Null when only a cached copy answered.
 */
export async function countLinkingProjects(targetType: LinkTargetType, targetId: string): Promise<number | null> {
  const queue = typeof window.prksProjectOperations === 'function'
  watchProjects()
  if (queue && !(await readQueueNow())) return null
  // A change that settles during the read can be in neither the answer nor the queue read after it.
  const turn = referenceTurn
  const before = waitingIds(operations.value)
  let fromServer = false
  const rows = await cachedRead(
    'project-references',
    `${targetType}:${targetId}`,
    `/api/projects/references?type=${encodeURIComponent(targetType)}&id=${encodeURIComponent(targetId)}`,
    parseList(parseProjectReference),
    () => listProjectReferences(targetType, targetId),
    undefined,
    window.PRKS_OFFLINE_DOMAIN_PROJECT_REFERENCES ?? 'project-references',
    () => (fromServer = true),
    true,
  )
  if (!fromServer) return null
  if (queue && !(await readQueueNow())) return null
  const pending = operations.value
  const after = waitingIds(pending)
  if (turn !== referenceTurn || [...before].some((id) => !after.has(id))) return null
  const queryClient = prksQueryClient()
  // The server holds a link here until its move away is answered, and a refused move leaves it here.
  const counting = pending.filter((op) => !(op.operation === 'MOVE_PROJECT_LINK' && isWaiting(op) &&
    (targetType !== 'passage' || (op.payload as { passage_id?: unknown } | null)?.passage_id !== targetId)))
  const waiting = counting.filter(isWaiting)
  const removed = new Set(waiting.filter((op) => REMOVALS.has(op.operation)).map((op) => op.entity_id))
  const deletingQuestions = new Set(waiting.filter((op) => op.operation === 'DELETE_PROJECT_QUESTION')
    .map((op) => (op.payload as { project_id?: unknown } | null)?.project_id))
  const heldDetail = (projectId: string) => {
    const known = knownProject(projectId, pending, queryClient)
    return !!known && 'questions' in known
  }
  const counted = new Set<string>()
  // Without the question tree, a waiting question deletion may remove a link on any question.
  const unsure = new Set<string>()
  const note = (projectId: string, questionId: unknown) => {
    if (questionId == null || !deletingQuestions.has(projectId) || heldDetail(projectId)) counted.add(projectId)
    else unsure.add(projectId)
  }
  for (const row of effectiveProjectReferences(rows ?? [], targetType, targetId, counting, queryClient)) {
    note(row.project_id, row.question_id)
  }
  // A waiting link to a Project this device has not read is not a reference yet, but it goes too.
  for (const op of waiting) {
    const payload = op.payload as {
      project_id?: unknown; question_id?: unknown; passage_id?: unknown; target?: { type?: unknown; id?: unknown }
    } | null
    if (typeof payload?.project_id !== 'string') continue
    const projectId = payload.project_id
    const kept = (op as { stored_link_id?: unknown }).stored_link_id
    let questionId = payload.question_id
    if (op.operation === 'CREATE_PROJECT_LINK') {
      if (payload.target?.type !== targetType || payload.target.id !== targetId) continue
    } else if (op.operation === 'MOVE_PROJECT_LINK') {
      questionId = (op.local_context?.reference as { question_id?: unknown } | undefined)?.question_id
    } else continue
    // A held detail is counted from its effective references.
    if (heldDetail(projectId)) continue
    if ([projectId, questionId, op.entity_id, kept].some((id) => typeof id === 'string' && removed.has(id))) continue
    note(projectId, questionId)
  }
  return [...unsure].some((projectId) => !counted.has(projectId)) ? null : counted.size
}

/** Reads the queue until this read is the one the page holds. False when the queue cannot be read. */
async function readQueueNow(): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await refreshProjectOperations()) return true
    if (queueFailed) return false
  }
  return false
}

/** The changes of one record that the server has not confirmed. Rejects when the queue cannot be read. */
export async function waitingChanges(recordId: string): Promise<ProjectOperation[]> {
  const rows = await window.prksProjectOperations?.()
  if (!rows) throw new ProjectUnavailable()
  return rows.filter((op) => op.entity_id === recordId && op.status !== 'acknowledged')
}

/** The Project as this device knows it, with its waiting changes: null when it has not read it. */
function knownProject(
  projectId: string,
  pending: readonly ProjectOperation[],
  queryClient: QueryClient,
): ProjectDetail | ProjectSummary | null {
  const held = queryClient.getQueryData<ProjectDetail | null>(prksQueryKeys.projects.detail(projectId)) ?? null
  return (
    effectiveProjectDetail(held, projectId, pending) ??
    queryClient.getQueryData<ProjectSummary[]>(prksQueryKeys.projects.list())?.find((row) => row.id === projectId) ??
    null
  )
}

/**
 * The references a record page shows: the read answer with this device's
 * pending links added and its pending removals taken out.
 */
export function effectiveProjectReferences(
  rows: readonly ProjectReference[],
  targetType: LinkTargetType,
  targetId: string,
  pending: readonly ProjectOperation[],
  queryClient: QueryClient = prksQueryClient(),
): ProjectReference[] {
  const project = window.prksEffectiveProjectReferences
  if (typeof project !== 'function') return [...rows]
  const held = (projectId: string) =>
    queryClient.getQueryData<ProjectDetail | null>(prksQueryKeys.projects.detail(projectId)) ?? null
  const known = {
    get: (projectId: string) => knownProject(projectId, pending, queryClient),
    /* A deleted question takes what is under it when the deletion runs, not after it. */
    before: (projectId: string, op: unknown) => {
      const at = (op as ProjectOperation).sequence
      const earlier = pending.filter((other) => at !== undefined && other.sequence !== undefined && other.sequence < at)
      return effectiveProjectDetail(held(projectId), projectId, earlier)
    },
  }
  return project(rows, { type: targetType, id: targetId }, pending, known)
}

function readState(loaded: () => boolean, query: { isError: { value: boolean }; error: { value: unknown } }) {
  const failed = computed(() => query.isError.value && !isAbortError(query.error.value))
  const isLoaded = computed(loaded)
  return {
    loaded: isLoaded,
    loading: computed(() => !isLoaded.value && !failed.value),
    loadFailed: computed(() => failed.value && !isLoaded.value),
    refreshFailed: computed(() => failed.value && isLoaded.value),
  }
}

/** The Projects list with this device's pending changes. Each mount refetches; the cached list paints at once. */
export function useProjectsList(queryClient: QueryClient = prksQueryClient()) {
  watchProjects(queryClient)
  const query = useQuery(
    {
      queryKey: prksQueryKeys.projects.list(),
      queryFn: ({ signal }) => readProjects(signal),
      refetchOnMount: 'always',
      meta: PROJECTS_READ_META,
    },
    queryClient,
  )
  const projects = computed<ProjectSummary[]>(() => {
    const rows = query.data.value ?? []
    const project = window.prksEffectiveProjects
    return typeof project === 'function' ? project(rows, operations.value) : rows
  })
  return {
    projects,
    // A Project made on this device shows before any list was read.
    ...readState(() => query.data.value !== undefined || projects.value.length > 0, query),
    retry: () => void query.refetch(),
  }
}

/**
 * One Project with this device's pending changes. `project` is `null` when
 * neither the server nor the queue has one with that id.
 */
export function useProjectDetail(projectId: MaybeRefOrGetter<string>, queryClient: QueryClient = prksQueryClient()) {
  watchProjects(queryClient)
  const query = useQuery(
    {
      queryKey: computed(() => prksQueryKeys.projects.detail(toValue(projectId))),
      queryFn: ({ signal }) => readProject(toValue(projectId), signal),
      // The coordinator reads the same Project for the tab title just before mount.
      staleTime: DETAIL_FRESH_MS,
      refetchOnMount: true,
      meta: PROJECTS_READ_META,
    },
    queryClient,
  )
  const project = computed<ProjectDetail | null | undefined>(() => {
    const read = query.data.value
    const effective = effectiveProjectDetail(read ?? null, toValue(projectId), operations.value)
    return effective ?? (read === undefined ? undefined : null)
  })
  return {
    project,
    ...readState(() => project.value !== undefined, query),
    retry: () => void query.refetch(),
  }
}

function abortError(): DOMException {
  return new DOMException('Research Project read aborted.', 'AbortError')
}

/**
 * The title of one Project for the coordinator's tab title, with this
 * device's pending changes, or `null` when there is no such Project. The
 * detail page reuses this read.
 *
 * Two panes can share the request, so `signal` ends only this caller's wait.
 */
export async function readProjectTitle(
  projectId: string,
  signal?: AbortSignal,
  queryClient: QueryClient = prksQueryClient(),
): Promise<string | null> {
  const project = await readEffectiveProject(projectId, signal, queryClient)
  if (project) window.prksWorkspaceLookRecords?.('#/projects/', [project])
  return project?.title ?? null
}

export function readEffectiveProject(
  projectId: string,
  signal?: AbortSignal,
  queryClient: QueryClient = prksQueryClient(),
): Promise<ProjectDetail | null> {
  if (signal?.aborted) return Promise.reject(abortError())
  // A route that opens a Project reads its title before the page mounts: a change in that gap must still refresh it.
  watchProjects(queryClient)
  const fetchDetail = (): Promise<ProjectDetail | null> =>
    queryClient
      .fetchQuery({
        queryKey: prksQueryKeys.projects.detail(projectId),
        queryFn: ({ signal: requestSignal }) => readProject(projectId, requestSignal),
        staleTime: 0,
        meta: PROJECTS_READ_META,
      })
      .catch((err: unknown) => {
        // A pane that leaves can cancel the shared request; this caller still waits.
        if (isCancelledError(err) && !signal?.aborted) return fetchDetail()
        throw err
      })
  const detail = async (): Promise<ProjectDetail | null> => {
    await refreshProjectOperations()
    let read: ProjectDetail | null
    try {
      read = await fetchDetail()
    } catch (err) {
      // A Project made on this device has a title before the server has the Project.
      const pending = effectiveProjectDetail(null, projectId, operations.value)
      if (!pending || isAbortError(err)) throw err
      return pending
    }
    return effectiveProjectDetail(read, projectId, operations.value)
  }
  const read = detail()
  if (!signal) return read
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    read.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}
