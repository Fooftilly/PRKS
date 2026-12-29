import { shallowReactive } from 'vue'
import type { AlikeWork } from '../../api/works-alike'

/**
 * The files a person was told about and added anyway, by the new Work's id.
 * Its page offers the merge until the person dismisses it or reloads PRKS.
 */
const added = shallowReactive(new Map<string, readonly AlikeWork[]>())

export function rememberAlike(workId: string, works: readonly AlikeWork[]): void {
  if (workId && works.length) added.set(workId, works)
}

export const alikeOfAdded = (workId: string): readonly AlikeWork[] => added.get(workId) ?? []

/** The file is merged away: nothing offers a merge with it again. */
export function alikeMerged(goneId: string): void {
  added.delete(goneId)
  for (const [workId, works] of [...added]) {
    const left = works.filter(work => work.id !== goneId)
    if (left.length === works.length) continue
    if (left.length) added.set(workId, left)
    else added.delete(workId)
  }
}

export function forgetAlike(workId: string): void {
  added.delete(workId)
}
