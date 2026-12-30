import { shallowRef } from 'vue'
import type { Look } from './looks'

export const LOOK_MODAL = 'look-modal'

export interface LookOutcome {
  /** Why not everything was saved, or null. */
  readonly reason: string | null
  /** What the record has now, when the save or its refusal says it. */
  readonly look?: Look
}

/** One opening of the window that chooses the color and symbol of a folder or a Research Project. */
export interface LookRequest {
  readonly name: string
  /** The icon of its kind, for a record without a symbol. */
  readonly icon: string
  readonly look: Look
  readonly subfolders: number
  save(look: Look, withSubfolders: boolean): Promise<LookOutcome>
}

export const lookRequest = shallowRef<LookRequest | null>(null)

export function openLook(request: LookRequest): void {
  lookRequest.value = request
  window.openModal?.(LOOK_MODAL)
}
