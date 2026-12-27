import { workCardCreditText, workCardId, workCardTitle, workCardYearPlain, type PrksWorkCardWork } from './work-card'

export interface ListedWork {
  readonly id: string
  readonly title: string
  readonly meta: string
  /** The filter of the list keeps it. Its card may not be drawn yet. */
  readonly shown: boolean
}

/** A file list on a page, for the classic scripts: they see all its files, not only the drawn cards. */
export interface WorkList {
  readonly el: HTMLElement
  works(): readonly ListedWork[]
  drawn(): number
  /** Draws at least `count` files. */
  draw(count: number): void
}

const lists = new Set<WorkList>()

export function registerWorkList(list: WorkList): () => void {
  lists.add(list)
  return () => { lists.delete(list) }
}

export function workListsIn(root: Node | null | undefined): WorkList[] {
  return root ? [...lists].filter((list) => root.contains(list.el)) : []
}

export function registerWorkLists(target: Window = window): void {
  target.prksWorkListsIn = workListsIn
}

export function listedWork(work: PrksWorkCardWork, shown: boolean): ListedWork {
  return {
    id: workCardId(work),
    title: workCardTitle(work),
    meta: [workCardCreditText(work), workCardYearPlain(work)].filter(Boolean).join(' · '),
    shown,
  }
}
