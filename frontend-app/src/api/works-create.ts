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

/** The upload key a New File submit sends, and a fresh one for a PDF the queue no longer holds. */
export interface PdfUploadKeys {
  current: () => string
  renew: () => string
  /** The server confirmed this key's draft write. */
  drafted: () => boolean
  markDrafted: () => void
}

/** The queue imported the uploaded PDF before this submit wrote its draft: the Work lacks the form's fields. */
export class PdfImportedElsewhere extends Error {
  constructor(readonly workId: string) {
    super('The PDF was imported before its draft was written.')
    this.name = 'PdfImportedElsewhere'
  }
}

function importedWork(item: ProcessingItem | null): string | null {
  return item && item.status === 'imported' && item.imported_work_id ? item.imported_work_id : null
}

/** This submit imports only after its draft write was confirmed, so any earlier import was another one. */
function ours(workId: string, keys: PdfUploadKeys): string {
  if (!keys.drafted()) throw new PdfImportedElsewhere(workId)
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

async function readyItem(file: File, keys: PdfUploadKeys): Promise<ProcessingItem | string> {
  const item = await upload(file, keys)
  const workId = importedWork(item)
  return workId ? ours(workId, keys) : item
}

async function fill(item: ProcessingItem, keys: PdfUploadKeys, draft: ProcessingDraftFill): Promise<string | null> {
  try {
    await fillProcessingItem(item.id, item.revision, draft)
  } catch (error) {
    if (!(error instanceof PrksApiError)) throw error
    const now = processingRefusal(error)?.item ?? null
    const workId = error.code === 'PROCESSING_ITEM_IMPORTED' ? importedWork(now) : null
    if (workId) return ours(workId, keys)
    // An earlier press of this submit wrote the draft and its answer was lost.
    if (error.code !== 'REVISION_CONFLICT' || now?.status !== 'ready') throw error
    await fillProcessingItem(now.id, now.revision, draft)
  }
  keys.markDrafted()
  return null
}

/**
 * The new Work's id. Every step repeats safely under the same upload key: a
 * submit pressed again after an unconfirmed answer finds the item it
 * uploaded, writes the draft again and gets the Work the first import made.
 */
export async function createWorkFromPdf(file: File, keys: PdfUploadKeys, draft: ProcessingDraftFill): Promise<string> {
  try {
    const ready = await readyItem(file, keys)
    if (typeof ready === 'string') return ready
    const done = await fill(ready, keys, draft)
    if (done) return done
    // The form's Folder and People, not the queue's fallbacks: one deleted meanwhile refuses.
    const chosen = { targetFolderId: draft.target_folder_id, personIds: draft.roles.map((role) => role.person_id) }
    return (await importProcessingItem(ready.id, chosen)).workId
  } catch (error) {
    noteFinalPrksTransportFailure(error)
    throw error
  }
}
