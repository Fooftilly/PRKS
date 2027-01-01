/** The cards of looked-up words. The PDF reader places each at its word and gives the element; Vue fills it. */
import { shallowRef } from 'vue'

export interface LookUp {
  readonly word: string
  readonly element: HTMLElement
  /** The pane of the reader: a link opens there, and a new record belongs to it. */
  readonly tabId: string
  /** The file of the word: its language decides which dictionary comes first. */
  readonly workId: string
  readonly close: () => void
}

export const lookUps = shallowRef<ReadonlyArray<LookUp & { id: number }>>([])
let count = 0

function openLookUp(lookUp: LookUp): () => void {
  const id = ++count
  lookUps.value = [...lookUps.value, { ...lookUp, id }]
  return () => {
    lookUps.value = lookUps.value.filter((each) => each.id !== id)
  }
}

export function registerLookUpBridge(target: Window & typeof globalThis): void {
  target.prksOpenLookUp = openLookUp
}
