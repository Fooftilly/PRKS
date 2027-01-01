import { noteFinalPrksTransportFailure, PrksApiError } from '../../api/http'
import { addLibraryPages } from '../../api/pictures'
import { managedPdfChanged } from '../work/managed-pdf-changed'
import { triedManifests } from './tried-manifests'

/** Nothing told whether the file has the pages: no request got an answer. */
export class PagesNotKnown extends Error {}

const answered = (error: unknown) => error instanceof PrksApiError && Boolean(error.code)

/** A file that has the pages of this manifest answers as if it got them now, so a lost answer is asked for again. */
export async function giveLibraryPages(workId: string, manifest: string): Promise<void> {
  try {
    await addLibraryPages(workId, manifest)
  } catch (error) {
    if (answered(error)) throw error
    await addLibraryPages(workId, manifest).catch((again: unknown) => {
      if (answered(again)) throw again
      noteFinalPrksTransportFailure(again)
      throw new PagesNotKnown('No answer', { cause: error })
    })
  }
  triedManifests.delete(workId)
}

/** False when the new file has no pages yet. Its page offers the address again. */
export async function giveNewFilePages(workId: string, manifest: string): Promise<boolean> {
  triedManifests.set(workId, manifest)
  try {
    if (!(await window.prksWaitForWorkOnServer?.(workId) ?? true)) return false
    await giveLibraryPages(workId, manifest)
  } catch {
    return false
  }
  // The new Work was shown before it had pages.
  managedPdfChanged(workId)
  return true
}
