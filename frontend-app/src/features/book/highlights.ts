/** The highlights and comments of one book: the server's list, and what this device still sends. */
import { shallowRef } from 'vue'
import { prksApiRequest } from '../../api/http'
import type { WorkPdfHighlight } from '../work/pdf-adapter'
import type { MarkedText } from './marks'

/** One annotation as the store of annotations holds it. A book has no rectangles: its place is in `custom`. */
export interface StoredAnnotation extends Record<string, unknown> {
  id: string
  contents?: string
  color?: string
  pageIndex: number
  custom?: Record<string, unknown>
}

export interface BookHighlight extends MarkedText, WorkPdfHighlight {
  readonly id: string
  readonly section: number
  readonly comment: string
  /** The chapter it was made in, or an empty text. */
  readonly chapter: string
  readonly stored: StoredAnnotation
}

export interface AnnotationBase {
  annotation_id: string
  present: boolean
  revision: number
  asset_id?: string
}

/** What the store of annotations reads and writes of an open book. */
export interface AnnotationRuntime {
  readonly workId: string
  /** Names the file: a change of another file of the Work is not for this list. */
  readonly filePath: string
  annotationCache?: { items: StoredAnnotation[] } | null
  annotationState?: unknown
}

const HIGHLIGHT = 9
const text = (value: unknown) => (typeof value === 'string' ? value : '')

export function highlightOf(stored: StoredAnnotation): BookHighlight | null {
  const custom = stored.custom ?? {}
  const place = custom.place as Partial<Record<string, unknown>> | undefined
  if (!stored.id || !Number.isSafeInteger(stored.pageIndex) || !place || !Number.isSafeInteger(place.start) || !Number.isSafeInteger(place.end)) return null
  return {
    id: String(stored.id), section: stored.pageIndex, stored,
    start: Number(place.start), end: Number(place.end), cfi: text(place.cfi),
    quote: text(custom.quote), prefix: text(custom.prefix),
    color: text(stored.color).toLowerCase(), meaning: text(custom.prksMeaning), comment: text(stored.contents), chapter: text(custom.chapter),
  }
}

export interface NewHighlight extends MarkedText {
  readonly section: number
  readonly suffix: string
  readonly color: string
  readonly meaning: string
  readonly chapter: string
}

export function storedHighlight(id: string, { section, start, end, cfi, quote, prefix = '', suffix, color, meaning, chapter }: NewHighlight): StoredAnnotation {
  return {
    id, type: HIGHLIGHT, pageIndex: section, contents: '', color,
    custom: { place: { start, end, cfi }, quote, prefix, suffix, ...(chapter ? { chapter } : {}), ...(meaning ? { prksMeaning: meaning } : {}) },
  }
}

/** Of a book that is no main file: its highlights stay out of sight. */
export function noHighlights(): ReturnType<typeof useHighlights> {
  return { list: shallowRef([]), known: shallowRef(false), read: () => Promise.resolve(), write: () => Promise.reject(new Error('no highlights here')), baseOf: () => null, byId: () => null, stop: () => {} }
}

/** The server keeps highlights by the main file of the Work, which another device can change while this one is open. */
function ofAnotherFile(snapshot: unknown, assetId: string): boolean {
  const { file_path: address } = (snapshot ?? {}) as { file_path?: unknown }
  return typeof address === 'string' && !address.startsWith(`/api/assets/${assetId}/`)
}

export function useHighlights(workId: string, assetId: string) {
  const runtime: AnnotationRuntime = { workId, filePath: `/api/assets/${assetId}/content` }
  const list = shallowRef<readonly BookHighlight[]>([])
  /** False until the server or this device told which highlights there are. Nothing can be written before. */
  const known = shallowRef(false)
  let stopped = false
  let reads = 0

  const items = () => runtime.annotationCache?.items ?? []

  async function show(): Promise<void> {
    await window.prksRefreshPendingPdfAnnotations?.()
    if (stopped) return
    const all = window.prksEffectiveWorkAnnotations?.(items(), workId, assetId) ?? []
    list.value = all.flatMap((one) => highlightOf(one) ?? [])
      .sort((a, b) => a.section - b.section || a.start - b.start || a.end - b.end)
  }

  function take(snapshot: unknown, fence: unknown): boolean {
    if (ofAnotherFile(snapshot, assetId)) {
      known.value = false
      return false
    }
    const taken = window.prksAdoptPdfAnnotationSnapshot?.(runtime, snapshot, 'DB', workId, fence) === true
    if (taken) known.value = true
    return taken
  }

  async function read(): Promise<void> {
    const mine = ++reads
    if (!known.value) {
      const kept = await window.prksLoadAcknowledgedPdfAnnotationSnapshot?.(workId)
      if (stopped) return
      if (kept && !known.value) take(kept, window.prksPdfAnnotationExportFence?.(runtime))
      await show()
    }
    try {
      const fence = window.prksPdfAnnotationExportFence?.(runtime)
      const mark = await window.prksOfflineReadMark?.().catch(() => null)
      const snapshot = await prksApiRequest(`/api/works/${encodeURIComponent(workId)}/annotations-snapshot`)
      if (stopped || mine !== reads) return
      if (take(snapshot, fence)) await window.prksPublishAcknowledgedPdfAnnotations?.(workId, snapshot, null, mark)
    } catch { /* The list that this device has stays, and the next connection reads again. */ }
    await show()
  }

  /** What the server last said of a highlight. An edit that starts now stands on it. */
  const baseOf = (id: string) => window.prksAcknowledgedPdfAnnotationBase?.(items(), runtime.annotationState, id) ?? null

  /** Rejects when this device could not record the change. `seen` is what the user saw when the edit began. */
  async function write(id: string, annotation: StoredAnnotation | null, seen = baseOf(id)): Promise<void> {
    if (!known.value || !seen || !window.prksSavePdfAnnotationDurably || !window.prksPdfAnnotationBaseForWrite) {
      throw new Error('the highlights are not read')
    }
    await window.prksSavePdfAnnotationDurably(workId, annotation && { annotation_id: id, annotation },
      () => ({ ...window.prksPdfAnnotationBaseForWrite!(runtime, id, seen, baseOf(id)!), asset_id: assetId }))
    await show()
  }

  const stops = [
    window.prksHoldReaderAnnotations?.(runtime),
    window.prksSync?.subscribe?.((event) => {
      // The tab that sends a change takes the answer into its own copy only.
      const op = (event as { relayed?: { op?: { entity_id?: unknown; operation?: unknown } } } | undefined)?.relayed?.op
      void (op?.entity_id === workId && String(op.operation).endsWith('_PDF_ANNOTATION') ? read() : show())
    }),
  ]
  void read()

  return {
    list, known, read, write, baseOf,
    byId: (id: string) => list.value.find((one) => one.id === id) ?? null,
    stop(): void {
      stopped = true
      for (const stop of stops) stop?.()
    },
  }
}

export type Highlights = ReturnType<typeof useHighlights>
