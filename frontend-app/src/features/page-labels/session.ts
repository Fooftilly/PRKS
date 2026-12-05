/**
 * Page labels for classic callers and the editor (#446).
 *
 * The PDF reader (`frontend/js/components/works-pdf.js`) watches a Work
 * through `window.prksPageLabels` and gives each answer to its viewer. The
 * labels come from PRKS, never from the PDF bytes. Without a connection a
 * watcher gets `null` and the reader shows PDF positions.
 */
import { readPageLabels, type PageLabelsState } from '../../api/page-labels'
import { pageReference, shownLabels } from './model'

export type ShowPageLabels = (labels: string[] | null) => void

export interface PageLabelsOpening {
  /** The 1-based PDF position the reader shows. */
  pageNumber?: number
  returnFocus?: HTMLElement | null
}

export type OpenPageLabels = (work: { id: string, title?: string }, options?: PageLabelsOpening) => void

export interface PageLabelsBridge {
  /** Calls `show` with the Work's labels now and after each change. Returns a function that stops it. */
  watch(workId: string, show: ShowPageLabels): () => void
  /** Opens the page numbering editor. False when it is not mounted. */
  open(work: { id: string, title?: string }, options?: PageLabelsOpening): boolean
  /** A page for people: `Page iv (PDF 6)`. */
  reference(labels: readonly string[] | null, pageNumber: number): string
}

const states = new Map<string, PageLabelsState>()
const watchers = new Map<string, Set<ShowPageLabels>>()
/** When the labels each Work shows were read or saved, or when its watch began. */
const latest = new Map<string, number>()
let sequence = 0
let opener: OpenPageLabels | null = null

function labelsOf(state: PageLabelsState | undefined): string[] | null {
  return state ? shownLabels(state.ranges, state.page_count) : null
}

function notify(workId: string): void {
  const labels = labelsOf(states.get(workId))
  for (const show of watchers.get(workId) ?? []) show(labels)
}

/** Marks the start of a read of labels. Its answer goes to `publishPageLabels` with this token. */
export function beginPageLabelsRead(): number {
  sequence += 1
  return sequence
}

/**
 * The Work's labels as PRKS holds them: every watcher of it shows them.
 * `read` is the token of the read that gave them; the answer of a save has none.
 * Within one document the revision decides: an earlier one never shows, a later one always does.
 * Otherwise an answer shows when its read began after the shown labels were read or saved.
 */
export function publishPageLabels(state: PageLabelsState, read?: number): void {
  const workId = state.work_id
  if (!watchers.has(workId)) return
  const held = states.get(workId)
  const sameDocument = held !== undefined && held.document_version === state.document_version
  if (sameDocument && state.revision < held.revision) return
  if (read === undefined) {
    sequence += 1
    latest.set(workId, sequence)
  } else if (read > (latest.get(workId) ?? 0)) {
    latest.set(workId, read)
  } else if (!sameDocument || state.revision === held.revision) {
    return
  }
  states.set(workId, state)
  notify(workId)
}

async function refresh(workId: string): Promise<void> {
  const mine = beginPageLabelsRead()
  try {
    publishPageLabels(await readPageLabels(workId), mine)
  } catch {
    if (watchers.has(workId) && mine > (latest.get(workId) ?? 0) && !states.has(workId)) notify(workId)
  }
}

export function watchPageLabels(workId: string, show: ShowPageLabels): () => void {
  let set = watchers.get(workId)
  if (!set) {
    set = new Set<ShowPageLabels>()
    watchers.set(workId, set)
    // A read that began for an earlier watch of the Work never shows.
    latest.set(workId, sequence)
  }
  const mine = set
  mine.add(show)
  if (states.has(workId)) show(labelsOf(states.get(workId)))
  void refresh(workId)
  return () => {
    mine.delete(show)
    if (mine.size === 0 && watchers.get(workId) === mine) {
      watchers.delete(workId)
      states.delete(workId)
      latest.delete(workId)
    }
  }
}

export function setPageLabelsOpener(open: OpenPageLabels | null): void {
  opener = open
}

export function pageLabelsBridge(): PageLabelsBridge {
  return {
    watch: watchPageLabels,
    open(work, options) {
      if (!opener) return false
      opener(work, options)
      return true
    },
    reference: pageReference,
  }
}

export function registerPageLabelsBridge(target: Window = window): void {
  target.prksPageLabels = pageLabelsBridge()
}

export function resetPageLabelsForTest(): void {
  states.clear()
  watchers.clear()
  latest.clear()
  opener = null
}
