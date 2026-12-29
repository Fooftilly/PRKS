import { shallowRef } from 'vue'
import type { Look } from './looks'

export const LOOK_MODAL = 'look-modal'

/** One opening of the window that chooses the color and symbol of a folder or a Research Project. */
export interface LookRequest {
  readonly name: string
  /** The icon of its kind, for a record without a symbol. */
  readonly icon: string
  readonly look: Look
  readonly subfolders: number
  /** Answers why the choice was not saved, or null. */
  save(look: Look, withSubfolders: boolean): Promise<string | null>
}

export const lookRequest = shallowRef<LookRequest | null>(null)

export function openLook(request: LookRequest): void {
  lookRequest.value = request
  window.openModal?.(LOOK_MODAL)
}
