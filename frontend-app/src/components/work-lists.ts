import { joinFacts } from '../i18n/bidi'
import { isVideoWork } from '../features/player-sites/video-work'
import { workCardCreditText, workCardId, workCardTitle, workCardYearPlain, type PrksWorkCardWork } from './work-card'

export interface ListedWork {
  readonly id: string
  readonly title: string
  readonly meta: string
  /** The filter of the list keeps it. Its card may not be drawn yet. */
  readonly shown: boolean
  readonly video: boolean
}

/** A file list on a page, for the classic scripts: they see all its files, not only the drawn cards. */
export interface WorkList {
  readonly el: HTMLElement
  works(): readonly ListedWork[]
  drawn(): number
  /** Draws at least `count` files. */
  draw(count: number): void
  /** Draws the files up to this one, when the list shows it. */
  drawFile(id: string): void
}

const lists = new Set<WorkList>()
const awaited = new WeakMap<Node, (list: WorkList) => void>()

export function registerWorkList(list: WorkList): () => void {
  lists.add(list)
  for (let node: Node | null = list.el; node; node = node.parentNode) {
    const come = awaited.get(node)
    awaited.delete(node)
    come?.(list)
  }
  return () => { lists.delete(list) }
}

/** The file lists in `root`, in their order on the page. */
export function workListsIn(root: Node | null | undefined): WorkList[] {
  if (!root) return []
  return [...lists].filter((list) => root.contains(list.el))
    .sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
}

/** Calls `come` once, for the next file list that mounts in `root`. */
export function onWorkList(root: Node, come: (list: WorkList) => void): void {
  awaited.set(root, come)
}

export function registerWorkLists(target: Window = window): void {
  target.prksOnWorkList = onWorkList
  target.prksWorkListsIn = workListsIn
}

export function listedWork(work: PrksWorkCardWork, shown: boolean): ListedWork {
  return {
    id: workCardId(work),
    title: workCardTitle(work),
    meta: joinFacts([workCardCreditText(work), workCardYearPlain(work)]),
    shown,
    // The sites can come after the list.
    get video() { return isVideoWork(work) },
  }
}
