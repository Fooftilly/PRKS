/**
 * The comments of a PDF beside its pages (#2324). The viewer tells where they
 * stand in the same frame in which it moves the pages, so the positions go to
 * the cards directly and only a changed list goes through Vue.
 */
import { readonly, shallowReactive, shallowRef } from 'vue'
import type { WorkPdfHighlight } from './pdf-adapter'

const STORAGE_KEY = 'prks.ui.workNotesView'

export type WorkNotesView = 'notes' | 'comments'

function storedView(): WorkNotesView {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'comments' ? 'comments' : 'notes'
  } catch {
    return 'notes'
  }
}

const view = shallowRef(storedView())

/** What the column beside a PDF shows, on this device. */
export const workNotesView = readonly(view)

export function setWorkNotesView(next: WorkNotesView): void {
  view.value = next
  try {
    localStorage.setItem(STORAGE_KEY, next)
  } catch {
    /* The choice then lasts for this page. */
  }
}

interface ViewerAnnotation {
  id: string
  pageIndex: number
  comment: string
  raw?: {
    type?: unknown
    color?: unknown
    modified?: unknown
    created?: unknown
    rect?: unknown
    segmentRects?: unknown
    custom?: { prksMeaning?: unknown } | null
  }
}

interface ViewerPlaces {
  places: readonly { annotation: ViewerAnnotation; top: number; bottom: number; end: number; right: number; lane: number; ink: string }[]
  selectedId: string
  currentPage: number
}

interface CommentViewer {
  onCommentPlaces?: (listener: (places: ViewerPlaces) => void) => () => void
  selectAnnotation: (id: string) => void
  scrollBy: (dx: number, dy: number) => void
  openSearch: () => void
  writeComment: (id: string) => void
  readTextUnder: (pageIndex: number, rects: readonly number[][]) => Promise<string>
}

export interface MarginComment {
  id: string
  page: number
  comment: string
  type: number
  highlight: WorkPdfHighlight
  ink: string
  changed: unknown
  rects: readonly number[][]
}

export interface CommentMargin {
  comments: readonly MarginComment[]
  selectedId: string
  currentPage: number
  viewer: CommentViewer | null
  /** The annotation whose comment box is open. */
  editing: string
  /** Where the comment box stands while the margin is shown. */
  dock: HTMLElement | null
  /** The last places of the viewer, for a margin that opens later. */
  places: ViewerPlaces['places']
  moved: (() => void) | null
}

const margins = new Map<string, CommentMargin>()
const stops = new WeakMap<CommentMargin, () => void>()

export function commentMargin(tabId: string): CommentMargin {
  let margin = margins.get(tabId)
  if (!margin) {
    margin = shallowReactive<CommentMargin>({
      comments: [], selectedId: '', currentPage: 1, viewer: null, editing: '', dock: null, places: [], moved: null,
    })
    margins.set(tabId, margin)
  }
  return margin
}

function corners(value: unknown): number[][] {
  return (Array.isArray(value) ? value : [value]).flatMap((entry) => {
    const { origin, size } = (entry ?? {}) as { origin?: { x: number; y: number }; size?: { width: number; height: number } }
    return origin && size ? [[origin.x, origin.y, origin.x + size.width, origin.y + size.height]] : []
  })
}

const read = new WeakMap<ViewerAnnotation, MarginComment>()

function commentOf({ annotation, ink }: ViewerPlaces['places'][number]): MarginComment {
  let comment = read.get(annotation)
  if (!comment) {
    const raw = annotation.raw ?? {}
    const meaning = raw.custom?.prksMeaning
    comment = {
      id: annotation.id,
      page: annotation.pageIndex + 1,
      comment: annotation.comment.trim(),
      type: Number(raw.type),
      highlight: { color: String(raw.color || ''), meaning: typeof meaning === 'string' ? meaning : '' },
      ink,
      changed: raw.modified || raw.created || null,
      rects: corners(raw.segmentRects ?? raw.rect),
    }
    read.set(annotation, comment)
  }
  return comment
}

function take(margin: CommentMargin, { places, selectedId, currentPage }: ViewerPlaces): void {
  const comments = places.map(commentOf)
  if (comments.length !== margin.comments.length || comments.some((comment, index) => comment !== margin.comments[index])) {
    margin.comments = comments
  }
  margin.selectedId = selectedId
  margin.currentPage = currentPage
  margin.places = places
  margin.moved?.()
}

/** Follows the viewer of the tab's file. A saved file can bring a new viewer. */
export function followCommentViewer(tabId: string, viewer: unknown): void {
  const next = (viewer as CommentViewer | null | undefined)?.onCommentPlaces ? viewer as CommentViewer : null
  const margin = next || margins.has(tabId) ? commentMargin(tabId) : null
  if (!margin || margin.viewer === next) return
  margin.viewer = next
  listen(margin)
}

function listen(margin: CommentMargin): void {
  stops.get(margin)?.()
  stops.delete(margin)
  if (!margin.viewer || !margin.moved) {
    take(margin, { places: [], selectedId: '', currentPage: 1 })
    return
  }
  const { viewer } = margin
  stops.set(margin, viewer.onCommentPlaces!((places) => {
    if (margin.viewer === viewer) take(margin, places)
  }))
}

export function dockCommentBox(margin: CommentMargin, place: HTMLElement | null): void {
  margin.dock = place
}

/** Shows the comments until the returned call: only then the viewer draws its lines. */
export function showCommentMargin(margin: CommentMargin, moved: () => void): () => void {
  margin.moved = moved
  listen(margin)
  return () => {
    margin.moved = null
    margin.dock = null
    listen(margin)
  }
}
