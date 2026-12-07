import { t } from '../../i18n'
import { computed, toValue, type MaybeRefOrGetter } from 'vue'
import { isCancelledError, MutationObserver, useQuery, type QueryClient } from '@tanstack/vue-query'
import { isAbortError, PrksApiError, serverExplanation } from '../../api/http'
import { getProject, listProjects, PROJECT_REVISION_CONFLICT, type ProjectDetail } from '../../api/projects'
import { prksQueryClient, type PrksQueryMeta } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'

const DETAIL_FRESH_MS = 2_000

export const PROJECTS_READ_META: PrksQueryMeta = { clientErrorSource: 'projects.fetch' }

/** The offline runtime refused a write and already told the user. Nothing was sent. */
export class ProjectOfflineRefusal extends Error {
  readonly prksOfflineRefused = true

  constructor() {
    super(t('projects.error.offline'))
    this.name = 'ProjectOfflineRefusal'
  }
}

export function isRevisionConflict(err: unknown): boolean {
  return err instanceof PrksApiError && err.status === 409 && err.code === PROJECT_REVISION_CONFLICT
}

/** The server's explanation when it sent one, otherwise `fallback`. */
export function projectActionMessage(err: unknown, fallback: string): string {
  if (err instanceof ProjectOfflineRefusal) return err.message
  return serverExplanation(err) || fallback
}

/**
 * Send one Research Project write. Writes are online-only mutations without
 * retry. Every sent write invalidates the whole Projects domain, failed or
 * not, because a lost reply cannot prove the server did not commit.
 */
export async function projectWrite<T>(run: () => Promise<T>, queryClient: QueryClient = prksQueryClient()): Promise<T> {
  if (window.prksOfflineGuardMutation?.(t('projects.error.offline')) === true) throw new ProjectOfflineRefusal()
  const mutation = new MutationObserver(queryClient, { mutationFn: run })
  try {
    return await mutation.mutate()
  } finally {
    mutation.reset()
    await queryClient.invalidateQueries({ queryKey: prksQueryKeys.projects.all() })
  }
}

/** Operations that remove a record a Project link names: the server cascades or moves the links. */
const LINK_TARGET_REMOVALS = new Set([
  'DELETE_WORK', 'DELETE_PERSON', 'DELETE_CONCEPT', 'DELETE_POSITION', 'DELETE_ARGUMENT', 'MERGE_WORKS',
])
/** Field operations that change the label or kind a Project link shows for its record. */
const LINK_LABEL_FIELDS: Readonly<Record<string, readonly string[]>> = {
  SET_WORK_METADATA_FIELD: ['title'],
  SET_PERSON_METADATA_FIELD: ['first_name', 'last_name'],
  SET_POSITION_FIELD: ['name'],
  SET_ARGUMENT_FIELD: ['name', 'kind'],
}

let watchedClient: QueryClient | null = null
let mergeWatchedClient: QueryClient | null = null

/**
 * Read every Project again after a change elsewhere, such as a Work or Person
 * merge. Invalidation does not cancel a read that has no observer, and such a
 * read landing late would mark its old answer fresh.
 */
export async function refreshProjects(queryClient: QueryClient = prksQueryClient()): Promise<void> {
  await queryClient.cancelQueries({ queryKey: prksQueryKeys.projects.all() })
  await queryClient.invalidateQueries({ queryKey: prksQueryKeys.projects.all() })
}

/** An ACK carries the server's reply as `acknowledged`; another tab's ACK arrives as `relayed`. */
export function changesLinkTargets(event: unknown): boolean {
  if (!event || typeof event !== 'object') return false
  const record = event as { relayed?: unknown }
  const ack = (record.relayed && typeof record.relayed === 'object' ? record.relayed : event) as {
    acknowledged?: unknown
    operation?: unknown
    op?: { payload?: { field?: unknown } }
  }
  if (!ack.acknowledged || typeof ack.operation !== 'string') return false
  if (LINK_TARGET_REMOVALS.has(ack.operation) || ack.operation === 'SET_CONCEPT_IDENTITY') return true
  const field = ack.op?.payload?.field
  return typeof field === 'string' && !!LINK_LABEL_FIELDS[ack.operation]?.includes(field)
}

/**
 * Refresh every Projects read once sync acknowledges a change to a record a
 * link names, in this tab or another, and after a merge another tab made.
 * Subscribes once per QueryClient.
 */
export function watchLinkTargets(queryClient: QueryClient = prksQueryClient()): void {
  const sync = window.prksSync
  if (watchedClient !== queryClient && typeof sync?.subscribe === 'function') {
    watchedClient = queryClient
    sync.subscribe((event) => {
      if (changesLinkTargets(event)) void queryClient.invalidateQueries({ queryKey: prksQueryKeys.projects.all() })
    })
  }
  const onMerged = window.prksOfflineOnMergedElsewhere
  if (mergeWatchedClient !== queryClient && typeof onMerged === 'function') {
    mergeWatchedClient = queryClient
    onMerged(() => void refreshProjects(queryClient))
  }
}

function readState<T>(query: {
  data: { value: T | undefined }
  isError: { value: boolean }
  error: { value: unknown }
}) {
  const loaded = computed(() => query.data.value !== undefined)
  const failed = computed(() => query.isError.value && !isAbortError(query.error.value))
  return {
    loaded,
    loading: computed(() => !loaded.value && !failed.value),
    loadFailed: computed(() => failed.value && !loaded.value),
    refreshFailed: computed(() => failed.value && loaded.value),
  }
}

/** The Projects list. Each mount refetches; the cached list paints at once. */
export function useProjectsList(queryClient: QueryClient = prksQueryClient()) {
  watchLinkTargets(queryClient)
  const query = useQuery(
    {
      queryKey: prksQueryKeys.projects.list(),
      queryFn: ({ signal }) => listProjects(signal),
      refetchOnMount: 'always',
      meta: PROJECTS_READ_META,
    },
    queryClient,
  )
  return {
    projects: computed(() => query.data.value ?? []),
    ...readState(query),
    retry: () => void query.refetch(),
  }
}

let readsStarted = 0
const landedReadStart = new Map<string, number>()

/** Reads one Project and notes when the read started, so a write can wait for a read that began after it. */
async function readProject(projectId: string, signal?: AbortSignal): Promise<ProjectDetail | null> {
  const started = ++readsStarted
  const project = await getProject(projectId, signal)
  landedReadStart.set(projectId, Math.max(landedReadStart.get(projectId) ?? 0, started))
  return project
}

/** Marks for Project reads: `started` names the latest read sent, `landed` the latest sent read that answered. */
export interface ProjectReadMarks {
  started(): number
  landed(): number
}

/** One Project. `project` is `null` when the server has none with that id. */
export function useProjectDetail(projectId: MaybeRefOrGetter<string>, queryClient: QueryClient = prksQueryClient()) {
  watchLinkTargets(queryClient)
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
  return {
    project: computed<ProjectDetail | null | undefined>(() => query.data.value),
    reads: {
      started: () => readsStarted,
      landed: () => landedReadStart.get(toValue(projectId)) ?? 0,
    } satisfies ProjectReadMarks,
    ...readState(query),
    retry: () => void query.refetch(),
  }
}

function abortError(): DOMException {
  return new DOMException('Research Project read aborted.', 'AbortError')
}

/**
 * The title of one Project for the coordinator's tab title, or `null` when
 * the server has none. The detail page reuses this read.
 *
 * Two panes can share the request, so `signal` ends only this caller's wait.
 */
export function readProjectTitle(
  projectId: string,
  signal?: AbortSignal,
  queryClient: QueryClient = prksQueryClient(),
): Promise<string | null> {
  if (signal?.aborted) return Promise.reject(abortError())
  // A route that opens a Project reads its title before the page mounts: a merge in that gap must still refresh it.
  watchLinkTargets(queryClient)
  const fetchTitle = (): Promise<string | null> =>
    queryClient
      .fetchQuery({
        queryKey: prksQueryKeys.projects.detail(projectId),
        queryFn: ({ signal: requestSignal }) => readProject(projectId, requestSignal),
        staleTime: 0,
        meta: PROJECTS_READ_META,
      })
      .then(
        (project) => (project ? project.title : null),
        // A pane that leaves can cancel the shared request; this caller still waits.
        (err: unknown) => {
          if (isCancelledError(err) && !signal?.aborted) return fetchTitle()
          throw err
        },
      )
  const read = fetchTitle()
  if (!signal) return read
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    read.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}
