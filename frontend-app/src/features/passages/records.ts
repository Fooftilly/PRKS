/**
 * The Passages of a Work for Vue surfaces.
 *
 * The classic runtime owns the cached read (`prksReadWorkPassages`), the
 * pending overlay (`prksEffectiveWorkPassages`) and the durable writers. This
 * module calls them and keeps no state.
 */
import { excerpt, type PassageRow } from './model'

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

/** The Work's Passages as the user should see them. `held` skips the read of the list. */
export async function readWorkPassages(workId: string, held?: PassageRow[] | null): Promise<WorkPassages> {
  const read = held === undefined ? await readRows(workId) : held
  const waiting = await operations()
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

export function watchQueue(listener: () => void): () => void {
  const stop = window.prksSync?.subscribe?.(() => listener())
  return typeof stop === 'function' ? stop : () => undefined
}

export async function saveTitle(row: PassageRow, title: string, workId: string): Promise<void> {
  if (!window.prksSavePassageTitleDurably) throw new Error('Passages are not available.')
  await window.prksSavePassageTitleDurably(row.id, title, { value: row.title, revision: row.revision }, workId)
}

export async function deletePassage(row: PassageRow, workId: string): Promise<void> {
  if (!window.prksDeletePassageDurably) throw new Error('Passages are not available.')
  await window.prksDeletePassageDurably(row.id, { work_id: workId, label: row.title || excerpt(row.quote, 60) })
}

/** Shows the page in the pane that owns the Work. False when that pane no longer shows it. */
export function showPage(ownerTabId: string, ownerGeneration: number, workId: string, pageIndex: number): boolean {
  return window.prksShowWorkPdfPage?.(ownerTabId, ownerGeneration, workId, pageIndex) === true
}
