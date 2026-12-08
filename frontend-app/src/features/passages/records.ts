/**
 * The Passages of a Work for Vue surfaces.
 *
 * The classic runtime owns the cached read (`prksReadWorkPassages`), the
 * pending overlay (`prksEffectiveWorkPassages`) and the durable writers. This
 * module calls them and keeps no state.
 */
import { excerpt, type PassageRow } from './model'
import type { LinkTarget } from '../../api/projects'

export interface WorkPassages {
  rows: PassageRow[]
  /** True when PRKS holds no answer of the server for the Work's list. */
  unread: boolean
  /** The rows of the server as last read, without the overlay; null when unread. */
  read: PassageRow[] | null
  operations: unknown[]
}

async function operations(): Promise<unknown[]> {
  try {
    const rows = await window.prksSync?.store?.listOperations?.()
    return Array.isArray(rows) ? rows : []
  } catch {
    return []
  }
}

async function readRows(workId: string): Promise<PassageRow[] | null> {
  try {
    const result = await window.prksReadWorkPassages?.(workId)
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
    read = unrecorded(waiting, workId) ? [] : await readRows(workId)
    waiting = await operations()
  }
  const shown = window.prksEffectiveWorkPassages?.(read ?? [], waiting, workId)
  return { rows: Array.isArray(shown) ? (shown as PassageRow[]) : (read ?? []), unread: read === null, read, operations: waiting }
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
  pageIndex: number
}

/** The Work's captures that the server refused. Their text exists only in the queue. */
export function refusedOf(waiting: readonly unknown[], workId: string): RefusedCapture[] {
  const refused: RefusedCapture[] = []
  for (const entry of waiting) {
    const op = entry as {
      op_id?: unknown
      operation?: unknown
      status?: unknown
      payload?: { quote?: unknown; page_index_start?: unknown } | null
      server_result?: { code?: unknown } | null
      local_context?: { work_id?: unknown }
    }
    if (op?.operation !== 'CREATE_PASSAGE' || op.status !== 'conflict' || op.local_context?.work_id !== workId) continue
    if (typeof op.op_id !== 'string') continue
    refused.push({
      opId: op.op_id,
      quote: typeof op.payload?.quote === 'string' ? op.payload.quote : '',
      code: typeof op.server_result?.code === 'string' ? op.server_result.code : '',
      pageIndex: Number(op.payload?.page_index_start) || 0,
    })
  }
  return refused
}

export async function discardRefused(opId: string): Promise<void> {
  const resolve = window.prksSync?.store?.resolveConflict
  if (typeof resolve !== 'function') throw new Error('The durable queue is not available.')
  await resolve(opId, false)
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
  const source = { source_sha256: row.source_sha256, base_document_version: row.base_document_version }
  return window.prksShowWorkPdfPage?.(ownerTabId, ownerGeneration, workId, row.asset_id, row.page_index_start, source) === true
}

/**
 * Opens the Work of a linked Passage at its first page. False while the file
 * does not hold the Passage's document: the page would not match the quote.
 */
export function openPassagePage(place: NonNullable<LinkTarget['passage']>): boolean {
  if (!canOpenPassagePage(place) || !window.prksOpenPassagePage) return false
  window.prksOpenPassagePage(place.work_id, place.asset_id, place.page_index_start, { source_sha256: place.source_sha256! })
  return true
}

export function canOpenPassagePage(place: NonNullable<LinkTarget['passage']>): boolean {
  return place.asset_state === 'active' && place.source_state === 'current' && !!place.source_sha256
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

/** Lets the user drag a region in the owning pane's reader and type its text. Resolves 'saved', 'cancelled' or 'unavailable'. */
export async function captureRegion(ownerTabId: string, ownerGeneration: number, workId: string, assetId: string): Promise<string> {
  const outcome = await window.prksBeginPdfPassageRegion?.(ownerTabId, ownerGeneration, workId, assetId)
  return typeof outcome === 'string' ? outcome : 'unavailable'
}
