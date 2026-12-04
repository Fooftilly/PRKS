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
/** The newest read or published answer of each Work; an older read never shows. */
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

/** The Work's labels as PRKS now holds them: every watcher of it shows them. */
export function publishPageLabels(state: PageLabelsState): void {
  if (!watchers.has(state.work_id)) return
  sequence += 1
  latest.set(state.work_id, sequence)
  states.set(state.work_id, state)
  notify(state.work_id)
}

async function refresh(workId: string): Promise<void> {
  sequence += 1
  const mine = sequence
  latest.set(workId, mine)
  try {
    const state = await readPageLabels(workId)
    // A save or a later read holds newer labels than this read.
    if (latest.get(workId) === mine) publishPageLabels(state)
  } catch {
    if (latest.get(workId) === mine && !states.has(workId)) notify(workId)
  }
}

export function watchPageLabels(workId: string, show: ShowPageLabels): () => void {
  const set = watchers.get(workId) ?? new Set<ShowPageLabels>()
  watchers.set(workId, set)
  set.add(show)
  if (states.has(workId)) show(labelsOf(states.get(workId)))
  void refresh(workId)
  return () => {
    set.delete(show)
    if (set.size === 0 && watchers.get(workId) === set) {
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
