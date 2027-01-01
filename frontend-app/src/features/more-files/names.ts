import { reactive, watch } from 'vue'
import { pageLeaveGuard } from '../../lifecycle/page-leave-guard'
import { readOnly } from '../library-role/role'
import { heldFiles } from './files'

/** A file name that is typed and not saved. */
export interface NameDraft {
  readonly workId: string
  /** The name that the user saw last. It is not replaced by another one unseen. */
  was: string
  name: string
}

/** By file. They wait here while the Details show another source. */
export const nameDrafts = reactive(new Map<string, NameDraft>())

const dirty = () => !readOnly.value && [...nameDrafts].some(([id, { workId, name, was }]) => name !== was
  && heldFiles(workId)?.files.some((file) => file.asset_id === id))

watch(dirty, (now) => pageLeaveGuard().sync('file-name', now, dirty), { flush: 'sync' })

/** Keeps only the names that the user changed. */
export function dropUnchangedNames(workId: string): void {
  for (const [id, draft] of [...nameDrafts]) if (draft.workId === workId && draft.name === draft.was) nameDrafts.delete(id)
}
