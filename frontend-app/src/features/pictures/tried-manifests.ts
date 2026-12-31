import { PrksApiError } from '../../api/http'
import { addLibraryPages, readPages } from '../../api/pictures'
import { managedPdfChanged } from '../work/managed-pdf-changed'

/** The manifest of each new file that got no pages from it, so that its page can offer the address again. */
export const triedManifests = new Map<string, string>()

/** Nothing told whether the file has the pages: the answer was lost, and so was the question after it. */
export class PagesNotKnown extends Error {}

/** A lost answer looks like a refusal, and a second try is refused because the pages are there. */
export async function pagesArrived(workId: string): Promise<boolean> {
  return (await readPages(workId)).length > 0
}

export async function giveLibraryPages(workId: string, manifest: string): Promise<void> {
  try {
    await addLibraryPages(workId, manifest)
  } catch (error) {
    const code = error instanceof PrksApiError ? error.code ?? '' : ''
    if (code.startsWith('IIIF_')) throw error
    const arrived = await pagesArrived(workId).catch(() => { throw code ? error : new PagesNotKnown('No answer', { cause: error }) })
    if (!arrived) throw error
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
