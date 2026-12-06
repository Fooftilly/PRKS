/**
 * Create a PDF Work through Files for Processing: stream the PDF to the
 * queue, replace the item's draft with the form's fields, then import it.
 *
 * A video Work is created through the durable CREATE_WORK operation, not
 * here: PDF bytes have no offline Blob design yet, so a PDF create stays
 * online-only. What a refusal means for the form stays with the New File
 * submit coordinator.
 */
import { PrksApiError, noteFinalPrksTransportFailure } from './http'
import {
  fillProcessingItem,
  importProcessingItem,
  processingRefusal,
  uploadProcessingItem,
  type ProcessingDraftFill,
  type ProcessingItem,
} from './processing-items'

/** A draft write the server confirmed for one upload key. */
export interface PdfDrafted {
  /** The written fields, as `JSON.stringify` gives them. */
  draft: string
  revision: number
}

/** The upload key a New File submit sends, and a fresh one for a PDF the queue no longer holds. */
export interface PdfUploadKeys {
  current: () => string
  renew: () => string
  /** This key's last confirmed draft write, or null. */
  drafted: () => PdfDrafted | null
  markDrafted: (drafted: PdfDrafted) => void
}

/** The queue imported the PDF from another draft than this press's: the Work lacks these details. */
export class PdfCreatedWithOtherDetails extends Error {
  constructor(readonly workId: string) {
    super('The PDF was imported from another draft.')
    this.name = 'PdfCreatedWithOtherDetails'
  }
}

function importedWork(item: ProcessingItem | null): string | null {
  return item && item.status === 'imported' && item.imported_work_id ? item.imported_work_id : null
}

/**
 * The Work of an imported item, when it was imported from the draft this
 * press confirmed: an import advances the revision once. Anything else was
 * another tab's import, or an earlier press's with fields changed since.
 */
function ours(item: ProcessingItem, keys: PdfUploadKeys, draft: ProcessingDraftFill): string {
  const workId = importedWork(item) ?? ''
  const drafted = keys.drafted()
  if (!drafted || drafted.draft !== JSON.stringify(draft) || item.revision !== drafted.revision + 1) {
    throw new PdfCreatedWithOtherDetails(workId)
  }
  return workId
}

async function upload(file: File, keys: PdfUploadKeys): Promise<ProcessingItem> {
  try {
    const { item } = await uploadProcessingItem(file, keys.current())
    if (item.status !== 'imported' || item.imported_work_id) return item
  } catch (error) {
    if (!(error instanceof PrksApiError) || error.code !== 'PROCESSING_ITEM_DELETED') throw error
  }
  // The item this key named was deleted from the queue, or its Work was:
  // nothing of this submit is left, so the PDF goes in again.
  return (await uploadProcessingItem(file, keys.renew())).item
}

function refusedItem(error: unknown, code: string): ProcessingItem | null {
  return error instanceof PrksApiError && error.code === code ? processingRefusal(error)?.item ?? null : null
}

/** Write the form's draft: the revision written, or the Work an import of this draft made. */
async function fill(item: ProcessingItem, keys: PdfUploadKeys, draft: ProcessingDraftFill): Promise<number | string> {
  let written: ProcessingItem
  try {
    written = await fillProcessingItem(item.id, item.revision, draft)
  } catch (error) {
    const imported = refusedItem(error, 'PROCESSING_ITEM_IMPORTED')
    if (importedWork(imported)) return ours(imported as ProcessingItem, keys, draft)
    // An earlier press wrote the draft and its answer was lost, or a queue edit moved the revision.
    const now = refusedItem(error, 'REVISION_CONFLICT')
    if (now?.status !== 'ready') throw error
    written = await fillProcessingItem(now.id, now.revision, draft)
  }
  keys.markDrafted({ draft: JSON.stringify(draft), revision: written.revision })
  return written.revision
}

/**
 * The new Work's id. Every step repeats safely under the same upload key: a
 * submit pressed again after an unconfirmed answer finds the item it
 * uploaded, writes the draft again and gets the Work the first import made.
 */
export async function createWorkFromPdf(file: File, keys: PdfUploadKeys, draft: ProcessingDraftFill): Promise<string> {
  try {
    let item = await upload(file, keys)
    if (importedWork(item)) return ours(item, keys, draft)
    for (let rewrites = 0; ; rewrites += 1) {
      const written = await fill(item, keys, draft)
      if (typeof written === 'string') return written
      try {
        // The form's draft, Folder, People and Tags: a change to any of them meanwhile refuses.
        return (await importProcessingItem(item.id, {
          revision: written,
          targetFolderId: draft.target_folder_id,
          personIds: draft.roles.map((role) => role.person_id),
          tagIds: draft.tags.map((tag) => tag.id),
        })).workId
      } catch (error) {
        const now = refusedItem(error, 'REVISION_CONFLICT')
        if (importedWork(now)) throw new PdfCreatedWithOtherDetails(importedWork(now) ?? '')
        // Another tab edited the draft after this write: write the form's draft again, once.
        if (now?.status !== 'ready' || rewrites > 0) throw error
        item = now
      }
    }
  } catch (error) {
    noteFinalPrksTransportFailure(error)
    throw error
  }
}
