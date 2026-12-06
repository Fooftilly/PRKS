/**
 * Create a PDF Work through Files for Processing: stream the PDF to the
 * queue, replace the item's draft with the form's fields, then import it.
 *
 * A video Work is created through the durable CREATE_WORK operation, not
 * here: PDF bytes have no offline Blob design yet, so a PDF create stays
 * online-only. What a refusal means for the form stays with the New File
 * submit coordinator.
 */
import { PrksApiError } from './http'
import {
  fillProcessingItem,
  importProcessingItem,
  processingRefusal,
  uploadProcessingItem,
  type ProcessingDraftFill,
  type ProcessingItem,
} from './processing-items'

/** The upload key a New File submit sends, and a fresh one for a PDF the queue no longer holds. */
export interface PdfUploadKeys {
  current: () => string
  renew: () => string
}

function importedWork(item: ProcessingItem | null): string | null {
  return item && item.status === 'imported' && item.imported_work_id ? item.imported_work_id : null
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

async function readyItem(file: File, keys: PdfUploadKeys): Promise<ProcessingItem | string> {
  const item = await upload(file, keys)
  return importedWork(item) ?? item
}

async function fill(item: ProcessingItem, draft: ProcessingDraftFill): Promise<string | null> {
  try {
    await fillProcessingItem(item.id, item.revision, draft)
    return null
  } catch (error) {
    if (!(error instanceof PrksApiError)) throw error
    const now = processingRefusal(error)?.item ?? null
    if (error.code === 'PROCESSING_ITEM_IMPORTED' && importedWork(now)) return importedWork(now)
    // An earlier press of this submit wrote the draft and its answer was lost.
    if (error.code === 'REVISION_CONFLICT' && now?.status === 'ready') {
      await fillProcessingItem(now.id, now.revision, draft)
      return null
    }
    throw error
  }
}

/**
 * The new Work's id. Every step repeats safely under the same upload key: a
 * submit pressed again after an unconfirmed answer finds the item it
 * uploaded, writes the draft again and gets the Work the first import made.
 */
export async function createWorkFromPdf(file: File, keys: PdfUploadKeys, draft: ProcessingDraftFill): Promise<string> {
  const ready = await readyItem(file, keys)
  if (typeof ready === 'string') return ready
  const done = await fill(ready, draft)
  if (done) return done
  // The form's Folder, not the queue's fallback: a Folder deleted meanwhile refuses.
  return (await importProcessingItem(ready.id, draft.target_folder_id)).workId
}
