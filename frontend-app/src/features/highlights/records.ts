/** Reads the highlights of a scope: from the server, else the first part that this device keeps. */
import { isAbortError, noteFinalPrksTransportFailure, prksApiRequest, PrksApiError } from '../../api/http'
import { isHighlightList, scopeKey, scopeQuery, type HighlightList, type HighlightScope, type HighlightWork, type Unsent, type UnsentPassages } from './model'

/** As many as the server gives at once. The unfiltered first part stays on the device. */
export const PART = 200

export interface HighlightQuery {
  scope: HighlightScope
  words: string
  meaning: string
  /** The search with bangs that `words` come from, when it also says in which files. Only the server can read that. */
  search?: string
  /** The mode of `search`: all fields. */
  any?: boolean
  /** Also the saved Passages. */
  passages?: boolean
}

/** From the device the list is not searched yet: unsent changes come first. `partial`: it is not the whole list. */
export interface HighlightRead {
  list: HighlightList
  /** The list that this device keeps, with a search of the server: an unsent change can match where the sent one does not. */
  kept?: HighlightList | null
  source: 'server' | 'device'
  partial: boolean
}

function invalid(): PrksApiError {
  return new PrksApiError('The highlights could not be read.', 200, 'invalid_response')
}

async function fromServer({ scope, words, meaning, search, any, passages }: HighlightQuery, offset: number, signal: AbortSignal): Promise<HighlightList> {
  const query: Record<string, string> = { ...scopeQuery(scope), limit: String(PART), offset: String(offset) }
  if (search) {
    query.search = search
    if (any) query.any = '1'
  } else if (words) query.q = words
  if (meaning) query.meaning = meaning
  if (passages) query.passages = '1'
  const value = await prksApiRequest('/api/highlights', { query, signal })
  if (!isHighlightList(value)) throw invalid()
  return value
}

async function kept(scope: HighlightScope): Promise<HighlightList | null> {
  const held = await window.prksOfflinePeekEntity?.('highlights', scopeKey(scope), 'highlights')
  return isHighlightList(held) ? held : null
}

/** The device keeps no list of the saved Passages. */
function fromDevice(list: HighlightList, passages = false): HighlightRead {
  return { list, source: 'device', partial: passages || list.total > list.highlights.length }
}

/** The sources with the changes that this device still sends, as `readUnsent` last found them. */
export function withSourceChanges(works: readonly HighlightWork[]): readonly HighlightWork[] {
  const changed = window.prksEffectiveWorkReferences?.('highlights', { works })?.works
  const named = (Array.isArray(changed) ? changed : works) as readonly HighlightWork[]
  const linked = window.prksEffectiveWorkRolesRows?.(named) ?? named
  return linked.map((work) => {
    const people = window.prksApplyPendingPersonNames?.(work.linked_people) ?? work.linked_people
    return people === work.linked_people ? work : { ...work, linked_people: people }
  })
}

/** The first part. Null when neither the server nor this device has the list. */
export async function readHighlights(query: HighlightQuery, signal: AbortSignal): Promise<HighlightRead | null> {
  const { scope, words, meaning } = query
  if (!words && !meaning) {
    const read = await window.prksOfflineReadEntity?.(
      'highlights',
      scopeKey(scope),
      `/api/highlights?${new URLSearchParams({ ...scopeQuery(scope), limit: String(PART) })}`,
      { signal, validate: isHighlightList, domain: 'highlights', requestPolicy: { dedupe: false } },
    )
    if (!isHighlightList(read?.value)) return null
    const list = read.value
    return read.source === 'server' ? { list, source: 'server', partial: false } : fromDevice(list)
  }
  try {
    const [list, held] = await Promise.all([fromServer(query, 0, signal), query.search ? null : kept(scope)])
    return { list, kept: held, source: 'server', partial: false }
  } catch (error) {
    if (isAbortError(error) || error instanceof PrksApiError) throw error
    noteFinalPrksTransportFailure(error)
    const list = query.search ? null : await kept(scope)
    if (!list) return null
    return fromDevice(list, query.passages)
  }
}

/** A later part of the same list. */
export function readMoreHighlights(query: HighlightQuery, offset: number, signal: AbortSignal): Promise<HighlightList> {
  return fromServer(query, offset, signal)
}

interface AnnotationOperation {
  operation?: unknown
  entity_id?: unknown
  status?: unknown
  sequence?: number
  payload?: { annotation_id?: unknown; annotation?: unknown } | null
}

interface HeldAnnotations {
  items?: readonly unknown[]
  annotations?: readonly { annotation_id?: unknown; revision?: unknown }[]
}

export interface UnsentHighlights {
  /** By Work and annotation id. */
  changes: ReadonlyMap<string, Unsent>
  /** New highlights by Work: their text is read only after they are sent. */
  created: ReadonlyMap<string, number>
  passages: UnsentPassages
}

export const NOTHING_UNSENT: UnsentHighlights = {
  changes: new Map(), created: new Map(), passages: { titles: new Map(), gone: new Set() },
}

/** What this device still sends about highlights and their sources, or null while the browser cannot read it. */
export async function readUnsent(): Promise<UnsentHighlights | null> {
  const fields = window.prksHighlightFields
  const [queue] = await Promise.all([
    window.prksRefreshPendingPdfAnnotations?.(),
    window.prksRefreshPendingWorkMetadata?.(),
    window.prksRefreshPendingWorkRoles?.(),
    window.prksRefreshPendingPersonNames?.(),
  ])
  if (queue === null) return null
  if (!Array.isArray(queue)) return NOTHING_UNSENT
  const passages = window.prksPendingPassages?.(queue) ?? NOTHING_UNSENT.passages
  if (!fields) return { ...NOTHING_UNSENT, passages }
  const latest = new Map<string, AnnotationOperation & { created: boolean }>()
  const sent = (queue as AnnotationOperation[])
    .filter((op) => /_PDF_ANNOTATION$/.test(String(op.operation)) && op.status !== 'acknowledged' && op.payload?.annotation_id)
    .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))
  for (const op of sent) {
    const key = `${String(op.entity_id)}\n${String(op.payload?.annotation_id)}`
    latest.set(key, { ...op, created: op.operation === 'CREATE_PDF_ANNOTATION' || !!latest.get(key)?.created })
  }
  const changes = new Map<string, Unsent>()
  const created = new Map<string, number>()
  const before = new Map<string, HeldAnnotations>()
  for (const [key, op] of latest) {
    const workId = String(op.entity_id)
    if (op.operation === 'DELETE_PDF_ANNOTATION') {
      changes.set(key, { gone: true })
      continue
    }
    const now = fields(op.payload?.annotation)
    if (!now) continue
    if (op.created) {
      created.set(workId, (created.get(workId) ?? 0) + 1)
      continue
    }
    if (!before.has(workId)) {
      const held = await window.prksOfflinePeekEntity?.('work-annotations-snapshot', workId)
      before.set(workId, (held as HeldAnnotations | null | undefined) ?? {})
    }
    const { items = [], annotations = [] } = before.get(workId)!
    const was = items.map(fields).find((item) => item?.id === op.payload?.annotation_id)
    const revision = annotations.find((each) => each.annotation_id === op.payload?.annotation_id)?.revision
    changes.set(key, {
      gone: false, comment: now.comment, color: now.color, meaning: now.meaning,
      samePlaceAs: was?.place === now.place && typeof revision === 'number' ? revision : null,
    })
  }
  return { changes, created, passages }
}

/** Changes of the files that a folder or a project has, and of the Passages. */
const MOVES_ROWS = /^(SET_WORK_FOLDER|(CREATE|MOVE|DELETE)_PROJECT_LINK|DELETE_PROJECT_QUESTION|(CREATE|DELETE)_PASSAGE|SET_PASSAGE_FIELDS)$/
/** Records that are gone: the highlights of a file, or the files of a scope. */
const GONE = /^(DELETE_(WORK|FOLDER|PROJECT|PASSAGE)|MERGE_WORKS)$/
/** Changes of what a citation says. */
const NAMES_SOURCE = /^((ADD|REMOVE)_WORK_PERSON_ROLE|SET_WORK_PERSON_ROLE_CREDIT|SET_PERSON_METADATA_FIELD)$/
const CITED_FIELDS = ['title', 'author_text', 'year', 'published_date']

interface SentOperation { operation?: unknown; payload?: { field?: unknown } | null }

function changesList(op: SentOperation): boolean {
  const operation = String(op.operation)
  return MOVES_ROWS.test(operation) || GONE.test(operation) || NAMES_SOURCE.test(operation)
    || (operation === 'SET_WORK_METADATA_FIELD' && CITED_FIELDS.includes(String(op.payload?.field)))
}

const mergeListeners = new Set<() => void>()
let heardMerges: Window['prksOfflineOnMergeLearned']

/** A merge is no queued operation, and the runtime keeps its listeners for ever. */
function watchMerges(listener: () => void): () => void {
  const onMerged = window.prksOfflineOnMergeLearned
  if (onMerged && heardMerges !== onMerged) {
    heardMerges = onMerged
    onMerged(() => mergeListeners.forEach((each) => each()))
  }
  mergeListeners.add(listener)
  return () => mergeListeners.delete(listener)
}

/** Runs when a highlight, its page number, its source or the files of a scope changed on this device, with `true`
 * once the server has the change. */
export function watchHighlights(listener: (sent: boolean) => void): () => void {
  interface Heard { acknowledged?: unknown; op?: SentOperation }
  const stop = window.prksSync?.subscribe?.((event) => {
    const heard = event as (Heard & { relayed?: Heard }) | undefined
    const answer = heard?.relayed ?? heard
    const operation = answer?.op?.operation
    if (operation === undefined) listener(false)
    else if (/_PDF_ANNOTATION$/.test(String(operation))) listener(!!answer?.acknowledged)
    else if (answer?.acknowledged && answer.op && changesList(answer.op)) listener(true)
  })
  const stopSources = window.prksWatchPassageSources?.(() => listener(true))
  const stopMerges = watchMerges(() => listener(true))
  return () => {
    stop?.()
    stopMerges()
    stopSources?.()
  }
}
