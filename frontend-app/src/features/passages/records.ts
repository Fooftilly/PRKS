/**
 * The Passages of a Work for Vue surfaces.
 *
 * The classic runtime owns the cached read (`prksReadWorkPassages`), the
 * pending overlay (`prksEffectiveWorkPassages`) and the durable writers. This
 * module calls them and keeps no state.
 */
import { excerpt, type PassageRow, type PassagePlaceNames } from './model'
import type { LinkTarget } from '../../api/projects'
import { pageLeaveGuard } from '../../lifecycle/page-leave-guard'

export interface WorkPassages {
  rows: PassageRow[]
  /** True when PRKS holds no answer of the server for the Work's list. */
  unread: boolean
  /** The rows of the server as last read, without the overlay; null when unread. */
  read: PassageRow[] | null
  operations: unknown[]
  /** False when the durable queue could not be read: the rows then lack the changes that wait. */
  queueRead: boolean
}

/** Null when the queue exists but could not be read: an unknown queue is never an empty one. */
async function operations(): Promise<unknown[] | null> {
  const store = window.prksSync?.store
  if (!store?.listOperations) return []
  try {
    const rows = await store.listOperations()
    return Array.isArray(rows) ? rows : null
  } catch {
    return null
  }
}

/** Each read follows an answer or a reconnect: one that joins an earlier request can miss that change. */
const FRESH = { requestPolicy: { dedupe: false } }

async function readRows(workId: string): Promise<PassageRow[] | null> {
  try {
    const result = await window.prksReadWorkPassages?.(workId, FRESH)
    return result && Array.isArray(result.value) ? (result.value as PassageRow[]) : null
  } catch {
    return null
  }
}

/** True while the Work is a creation that the server has not recorded: the server answers 404 for its list. */
function unrecorded(waiting: readonly unknown[], workId: string): boolean {
  return waiting.some((entry) => {
    const op = entry as { operation?: unknown; entity_id?: unknown; status?: unknown }
    return op?.operation === 'CREATE_WORK' && op.entity_id === workId && op.status !== 'acknowledged'
  })
}

/** The Work's Passages as the user should see them. `held` skips the read of the list. */
export async function readWorkPassages(workId: string, held?: PassageRow[] | null): Promise<WorkPassages> {
  let waiting = await operations()
  let read = held
  if (read === undefined) {
    read = waiting !== null && unrecorded(waiting, workId) ? [] : await readRows(workId)
    if (waiting !== null) waiting = await operations()
  }
  if (waiting === null) return { rows: read ?? [], unread: read === null, read, operations: [], queueRead: false }
  const shown = window.prksEffectiveWorkPassages?.(read ?? [], waiting, workId)
  return {
    rows: Array.isArray(shown) ? (shown as PassageRow[]) : (read ?? []),
    unread: read === null,
    read,
    operations: waiting,
    queueRead: true,
  }
}

/** The ids of the Work's Passage operations that still wait for the server. */
export function unsettledOf(waiting: readonly unknown[], workId: string): string[] {
  const ids: string[] = []
  for (const entry of waiting) {
    const op = entry as { op_id?: unknown; status?: unknown; entity_type?: unknown; local_context?: { work_id?: unknown } }
    if (op?.entity_type !== 'passage' || op.local_context?.work_id !== workId) continue
    if (op.status !== 'pending' && op.status !== 'syncing') continue
    if (typeof op.op_id === 'string') ids.push(op.op_id)
  }
  return ids
}

export interface RefusedCapture {
  opId: string
  quote: string
  /** The server's refusal code. */
  code: string
  /** Where it was, as `pageReference` names it. */
  place: PassagePlaceNames
  /** The queued operation, for the offline runtime's discard rule. */
  op: unknown
}

function refusedPlace(page: number, payload: { capture_method?: string; capture_detail?: Record<string, unknown> } | null | undefined): PassagePlaceNames {
  return { page_index_start: page, page_index_end: page, capture_method: payload?.capture_method, capture_detail: payload?.capture_detail }
}

/** The Work's captures that the server refused. Their text exists only in the queue. */
export function refusedOf(waiting: readonly unknown[], workId: string): RefusedCapture[] {
  const refused: RefusedCapture[] = []
  for (const entry of waiting) {
    const op = entry as {
      op_id?: unknown
      operation?: unknown
      status?: unknown
      payload?: { quote?: unknown; page_index_start?: unknown; capture_method?: string; capture_detail?: Record<string, unknown> } | null
      server_result?: { code?: unknown } | null
      local_context?: { work_id?: unknown }
    }
    if (op?.operation !== 'CREATE_PASSAGE' || op.status !== 'conflict' || op.local_context?.work_id !== workId) continue
    if (typeof op.op_id !== 'string') continue
    refused.push({
      opId: op.op_id,
      quote: typeof op.payload?.quote === 'string' ? op.payload.quote : '',
      code: typeof op.server_result?.code === 'string' ? op.server_result.code : '',
      place: refusedPlace(Number(op.payload?.page_index_start) || 0, op.payload),
      op: entry,
    })
  }
  return refused
}

export async function discardRefused(capture: RefusedCapture): Promise<void> {
  const sync = window.prksSync
  if (typeof sync?.resolveConflict !== 'function') throw new Error('The durable queue is not available.')
  await sync.resolveConflict(capture.op, 'discard')
}

/**
 * The list after a failed read: the held list under the current queue knows only the rows that waiting operations
 * name. A row whose operation the server answered since it was shown stays as it was shown, so an answered
 * deletion does not bring its Passage back.
 */
export function keepShown(shown: readonly PassageRow[], kept: readonly PassageRow[], waiting: readonly unknown[], workId: string): PassageRow[] {
  const named = new Set<string>()
  for (const entry of waiting) {
    const op = entry as { entity_id?: unknown; status?: unknown; entity_type?: unknown; local_context?: { work_id?: unknown } }
    if (op?.entity_type !== 'passage' || op.local_context?.work_id !== workId) continue
    if ((op.status === 'pending' || op.status === 'syncing') && typeof op.entity_id === 'string') named.add(op.entity_id)
  }
  const before = new Map(shown.map((row) => [row.id, row]))
  const rows: PassageRow[] = []
  const placed = new Set<string>()
  for (const row of kept) {
    const pick = named.has(row.id) ? row : before.get(row.id)
    if (!pick) continue
    rows.push(pick)
    placed.add(row.id)
  }
  for (const row of shown) if (!placed.has(row.id) && !named.has(row.id)) rows.push(row)
  return rows
}

interface Answered {
  acknowledged?: unknown
  op?: { entity_type?: unknown }
}

/**
 * `answered` is true when the server answered a Passage operation, in this tab or in another one. The held list
 * is then older than the server: a Work merge moves a Passage, so the Work an operation was queued on does not
 * say which list it changed.
 */
export function watchQueue(listener: (answered: boolean) => void): () => void {
  const stop = window.prksSync?.subscribe?.((event) => {
    const heard = event as (Answered & { relayed?: Answered }) | undefined
    const answer = heard?.relayed ?? heard
    listener(!!answer?.acknowledged && answer.op?.entity_type === 'passage')
  })
  return typeof stop === 'function' ? stop : () => undefined
}

/** Hears each change of a file of the Work: its page labels, its bytes or an annotation that a Passage names. */
export function watchSources(workId: () => string, listener: () => void): () => void {
  const stop = window.prksWatchPassageSources?.((changed) => {
    if (changed === workId()) listener()
  })
  return typeof stop === 'function' ? stop : () => undefined
}

/** Whether the Work panel of that pane still shows the Work. */
export function panelShows(ownerTabId: string, ownerGeneration: number, workId: string): boolean {
  return window.prksCapturedWorkPanelStill?.({ tabId: ownerTabId, generation: ownerGeneration, workId }) === true
}

export interface TitleBase {
  title: string
  revision: number
}

export interface TitleDraft {
  workId: string
  passageId: string
  value: string
  base: TitleBase
}

interface OwnerPane {
  generation?: unknown
  destroyed?: boolean
  ui?: Record<string, unknown>
}

export const DRAFT_KEY = 'passageTitleDraft'
/** Changed titles whose Passage left the list: each waits for Copy text or Discard. */
const STRANDED_KEY = 'passageTitlesStranded'
const LEAVE_KEY = 'passage-title:'

function ownerPane(ownerTabId: string): OwnerPane | null {
  const get = window.prksGetTabContext as ((tabId: string) => OwnerPane | null | undefined) | undefined
  const pane = typeof get === 'function' ? get(ownerTabId) : null
  return pane && !pane.destroyed ? pane : null
}

/** The pane's UI state while it still shows that generation: the panel unmounts each time another pane takes focus. */
function paneUi(ownerTabId: string, ownerGeneration: number): Record<string, unknown> | null {
  const pane = ownerPane(ownerTabId)
  if (!pane || pane.generation !== ownerGeneration) return null
  if (!pane.ui || typeof pane.ui !== 'object') pane.ui = {}
  return pane.ui
}

interface Stranded {
  workId: string
  generation: number
  drafts: TitleDraft[]
}

/** The changed titles the pane holds for the route it shows now. */
export function changedTitles(pane: unknown): string[] {
  const owner = pane && typeof pane === 'object' ? (pane as OwnerPane) : null
  if (!owner || owner.destroyed) return []
  const held = owner.ui?.[DRAFT_KEY] as (TitleDraft & { generation?: unknown }) | undefined
  const stranded = owner.ui?.[STRANDED_KEY] as Stranded | undefined
  return [
    ...(held && held.generation === owner.generation && held.value !== held.base.title ? [held] : []),
    ...(stranded && stranded.generation === owner.generation ? stranded.drafts : []),
  ].map((draft) => draft.value)
}

function syncLeave(ownerTabId: string): void {
  const still = () => changedTitles(ownerPane(ownerTabId)).length > 0
  pageLeaveGuard().sync(LEAVE_KEY + ownerTabId, still(), still)
}

export function heldTitleDraft(ownerTabId: string, ownerGeneration: number, workId: string): TitleDraft | null {
  const held = paneUi(ownerTabId, ownerGeneration)?.[DRAFT_KEY] as (TitleDraft & { generation?: number }) | undefined
  return held && held.workId === workId && held.generation === ownerGeneration ? held : null
}

/** Holds the draft on the pane; a changed title also holds the browser's leave warning while the pane shows that route. */
export function holdTitleDraft(ownerTabId: string, ownerGeneration: number, draft: TitleDraft | null): void {
  const ui = paneUi(ownerTabId, ownerGeneration)
  if (!ui) return
  if (draft) ui[DRAFT_KEY] = { ...draft, generation: ownerGeneration }
  else delete ui[DRAFT_KEY]
  syncLeave(ownerTabId)
}

export function strandedTitles(ownerTabId: string, ownerGeneration: number, workId: string): TitleDraft[] {
  const held = paneUi(ownerTabId, ownerGeneration)?.[STRANDED_KEY] as Stranded | undefined
  return held && held.workId === workId && held.generation === ownerGeneration ? held.drafts : []
}

export function holdStrandedTitles(ownerTabId: string, ownerGeneration: number, workId: string, drafts: TitleDraft[]): void {
  const ui = paneUi(ownerTabId, ownerGeneration)
  if (!ui) return
  if (drafts.length) ui[STRANDED_KEY] = { workId, generation: ownerGeneration, drafts: [...drafts] }
  else delete ui[STRANDED_KEY]
  syncLeave(ownerTabId)
}

/** Ends the held draft after its Save, unless the pane holds a later one. */
export function settleTitleDraft(ownerTabId: string, ownerGeneration: number, saved: TitleDraft): void {
  const held = heldTitleDraft(ownerTabId, ownerGeneration, saved.workId)
  if (!held || held.passageId !== saved.passageId || held.value !== saved.value || held.base.revision !== saved.base.revision) return
  holdTitleDraft(ownerTabId, ownerGeneration, null)
}

const titleSaves = new Map<string, { draft: TitleDraft; done: Promise<void> }>()

/** The Save of that pane's title that still runs: a panel mounted again waits for it instead of starting another. */
export function runningTitleSave(ownerTabId: string, ownerGeneration: number, passageId: string): { draft: TitleDraft; done: Promise<void> } | null {
  return titleSaves.get(`${ownerTabId}:${ownerGeneration}:${passageId}`) ?? null
}

export function saveTitleOfPane(ownerTabId: string, ownerGeneration: number, draft: TitleDraft): Promise<void> {
  const key = `${ownerTabId}:${ownerGeneration}:${draft.passageId}`
  const done = saveTitle(draft.passageId, draft.value, draft.base, draft.workId)
  const entry = { draft, done }
  titleSaves.set(key, entry)
  const end = () => {
    if (titleSaves.get(key) === entry) titleSaves.delete(key)
  }
  done.then(end, end)
  return done
}

export async function saveTitle(passageId: string, title: string, base: TitleBase, workId: string): Promise<void> {
  if (!window.prksSavePassageTitleDurably) throw new Error('Passages are not available.')
  await window.prksSavePassageTitleDurably(passageId, title, { value: base.title, revision: base.revision }, workId)
}

export async function deletePassage(row: PassageRow, workId: string): Promise<void> {
  if (!window.prksDeletePassageDurably) throw new Error('Passages are not available.')
  await window.prksDeletePassageDurably(row.id, { work_id: workId, label: row.title || excerpt(row.quote, 60) })
}

/** Shows the Passage's first page in the pane that owns the Work. False when that pane does not show the Passage's document. */
export function showPage(ownerTabId: string, ownerGeneration: number, workId: string, row: PassageRow): boolean {
  const source = window.prksPassageJumpSource?.(row) ?? {}
  return window.prksShowWorkPdfPage?.(ownerTabId, ownerGeneration, workId, row.asset_id, row.page_index_start, source) === true
}

/**
 * Opens the Work of a linked Passage at its first page. False while the file
 * does not hold the Passage's document: the page would not match the quote.
 */
export function openPassagePage(place: NonNullable<LinkTarget['passage']>, passageId: string): boolean {
  if (!canOpenPassagePage(place) || !window.prksOpenPassagePage) return false
  window.prksOpenPassagePage(place.work_id, place.asset_id, place.page_index_start, { passage: passageId, source_sha256: place.source_sha256! })
  return true
}

export function canOpenPassagePage(place: NonNullable<LinkTarget['passage']>): boolean {
  return place.asset_primary && place.asset_state === 'active' && place.source_state === 'current' && !!place.source_sha256
}

/** The next capture in the owning pane's reader corrects `row`. `null` ends that. False when the reader does not show the file. */
export function setCorrection(ownerTabId: string, ownerGeneration: number, workId: string, assetId: string, row: PassageRow | null): boolean {
  return window.prksSetPdfPassageCorrection?.(ownerTabId, ownerGeneration, workId, assetId, row ? row.id : '') === true
}

/** The Passage that the next capture in the owning pane's reader corrects, or ''. */
export function correctionOf(ownerTabId: string, ownerGeneration: number, workId: string): string {
  const id = window.prksPdfPassageCorrection?.(ownerTabId, ownerGeneration, workId)
  return typeof id === 'string' ? id : ''
}

/**
 * Lets the user drag a region in the owning pane's reader and type its text.
 * `picked` hears that the rectangle is chosen. Resolves 'saved', 'cancelled' or 'unavailable'.
 */
export async function captureRegion(
  ownerTabId: string, ownerGeneration: number, workId: string, assetId: string, picked: () => void,
): Promise<string> {
  const outcome = await window.prksBeginPdfPassageRegion?.(ownerTabId, ownerGeneration, workId, assetId, picked)
  return typeof outcome === 'string' ? outcome : 'unavailable'
}

export function cancelRegion(ownerTabId: string, ownerGeneration: number, workId: string, assetId: string): void {
  window.prksCancelPdfPassageRegion?.(ownerTabId, ownerGeneration, workId, assetId)
}
