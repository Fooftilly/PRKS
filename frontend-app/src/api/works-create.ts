/**
 * Create a PDF Work through Files for Processing: stream the PDF to the
 * queue, replace the item's draft with the form's fields, then import it.
 *
 * A video Work is created through the durable CREATE_WORK operation, not
 * here: PDF bytes have no offline Blob design yet, so a PDF create stays
 * online-only. What a refusal means for the form stays with the New File
 * submit coordinator.
 */
import { stopLarge } from '../features/add-source/large-uploads'
import { pageLeaveGuard } from '../lifecycle/page-leave-guard'
import { SourcePdf, type SavedFrom } from './sources'
import { PrksApiError, isAbortError, noteFinalPrksTransportFailure } from './http'
import {
  dropUntouchedItem,
  fillProcessingItem,
  getProcessingItem,
  importProcessingItem,
  processingRefusal,
  takeSourcePdf,
  uploadProcessingItem,
  UNTOUCHED,
  type ProcessingDraftFill,
  type ProcessingImportChoice,
  type ProcessingItem,
  type ProcessingNewPerson,
  type PageItem,
} from './processing-items'

/** Where the bytes come from: this device, or an outside source through the server. */
export type PdfOrigin = File | SourcePdf

const send = (origin: PdfOrigin, key: string) =>
  origin instanceof SourcePdf ? takeSourcePdf(origin, key) : uploadProcessingItem(origin, key)

/** What one press creates: the queue draft, and the people who come into being with the Work. */
interface Wanted {
  draft: ProcessingDraftFill
  people: readonly ProcessingNewPerson[]
  savedFrom?: SavedFrom | null
  /** The queue items of the further pages of a source of pictures. */
  pages: readonly PageItem[]
}

/** A picture that follows the first one of its source. */
export interface FurtherPage {
  file: File
  keys: PdfUploadKeys
}

/** A draft write the server confirmed for one upload key. */
export interface PdfDrafted {
  /** What the press wanted, as `JSON.stringify` gives it. */
  wanted: string
  revision: number
}

/** The upload key a New File submit sends, and a fresh one for a PDF the queue no longer holds. */
export interface PdfUploadKeys {
  current: () => string
  renew: () => string
  /** This key's last confirmed draft write, or null. */
  drafted: () => PdfDrafted | null
  markDrafted: (drafted: PdfDrafted) => void
  /** The upload that began when the PDF was chosen, or null. */
  early: () => PdfEarlyUpload | null
  setEarly: (early: PdfEarlyUpload) => void
  /** Whether this is the first time that the PDF is found in the Library. */
  firstCopy: () => boolean
}

/** An upload begun before Create. */
export interface PdfEarlyUpload {
  /** The queue item's id, or null when the upload failed. */
  item: Promise<string | null>
  /** Create relies on the upload: from then on only the queue may remove it. */
  used: boolean
  /** Somebody stopped it. */
  stopped: boolean
}

interface UploadRecord {
  opening: string
  file: PdfOrigin
  key: string
  drafted: PdfDrafted | null
  early: PdfEarlyUpload | null
  copyShown: boolean
}

/**
 * The upload keys of one form: one key and draft receipt per opening and
 * PDF. A press's keys write only to the record they were made for, so a late
 * answer to an earlier opening never changes a later opening's key.
 */
export function pdfUploadKeys(newKey: () => string): (opening: string, file: PdfOrigin) => PdfUploadKeys {
  let latest: UploadRecord | null = null
  return (opening, file) => {
    if (!latest || latest.opening !== opening || latest.file !== file) {
      latest = { opening, file, key: newKey(), drafted: null, early: null, copyShown: false }
    }
    const record = latest
    return {
      current: () => record.key,
      renew: () => {
        record.key = newKey()
        record.drafted = null
        record.early = null
        return record.key
      },
      drafted: () => record.drafted,
      markDrafted: (drafted) => {
        record.drafted = drafted
      },
      early: () => record.early,
      setEarly: (early) => {
        record.early = early
      },
      firstCopy: () => {
        const first = !record.copyShown
        record.copyShown = true
        return first
      },
    }
  }
}

const keptUploads = new WeakSet<PrksApiError>()

/** The refusal came after the upload, so the PDF stays in Files for Processing. */
export function pdfKeptAfter(error: unknown): boolean {
  return error instanceof PrksApiError && keptUploads.has(error)
}

/** The queue imported the PDF from another draft than this press's: the Work lacks these details. */
export class PdfCreatedWithOtherDetails extends Error {
  constructor(readonly workId: string) {
    super('The PDF was imported from another draft.')
    this.name = 'PdfCreatedWithOtherDetails'
  }
}

/** The Library has the file already. Nothing is created: the next press goes on, and `dropPdfUpload` takes the PDF back. */
export class SameFileInLibrary extends Error {
  constructor(readonly itemId: string) {
    super('The Library has this file already.')
    this.name = 'SameFileInLibrary'
  }
}

function importedWork(item: ProcessingItem | null): string | null {
  return item && item.status === 'imported' && item.imported_work_id ? item.imported_work_id : null
}

function choice(revision: number, { draft, people, savedFrom, pages }: Wanted): ProcessingImportChoice {
  return {
    revision,
    targetFolderId: draft.target_folder_id,
    personIds: draft.roles.map((role) => role.person_id),
    tagIds: draft.tags.map((tag) => tag.id),
    newPeople: people,
    savedFrom,
    pages,
  }
}

/** An import that refused a revision this press wrote: the Work another import made, if any. */
function importedByAnother(error: unknown): never {
  const now = refusedItem(error, 'REVISION_CONFLICT')
  if (importedWork(now)) throw new PdfCreatedWithOtherDetails(importedWork(now) ?? '')
  throw error
}

/**
 * The Work of an imported item, when this press's confirmed draft and
 * choices made it. The server answers only the import that recorded them;
 * another tab's, the queue's, or one from fields changed since refuses.
 */
async function ours(item: ProcessingItem, keys: PdfUploadKeys, wanted: Wanted): Promise<string> {
  const drafted = keys.drafted()
  if (!drafted || drafted.wanted !== JSON.stringify(wanted)) {
    throw new PdfCreatedWithOtherDetails(importedWork(item) ?? '')
  }
  try {
    return (await importProcessingItem(item.id, choice(drafted.revision, wanted))).workId
  } catch (error) {
    return importedByAnother(error)
  }
}

/** Send the PDF before Create, under the key Create will use. Resolves to the queue item's id. */
export function startPdfUpload(file: File, keys: PdfUploadKeys, refused: (error: unknown) => void = () => {}): Promise<string | null> {
  const item = uploadProcessingItem(file, keys.current()).then(({ item: sent }) => sent.id, (error: unknown) => {
    refused(error)
    if (isAbortError(error)) early.stopped = true
    return null
  })
  const early: PdfEarlyUpload = { item, used: false, stopped: false }
  keys.setEarly(early)
  return item
}

/**
 * Take back an early upload no Create used, unless somebody edited it in the
 * queue. The upload ends first: a server that has the whole PDF keeps it even
 * when the browser no longer waits for the answer, and only the answer names it.
 * A large file that still goes up is stopped.
 */
export async function dropPdfUpload(keys: PdfUploadKeys): Promise<void> {
  const early = keys.early()
  if (!early || early.used) return
  stopLarge(keys.current())
  const id = await early.item
  if (id) await dropUntouchedItem(id)
}

/** The item of the upload that began when the PDF was chosen, as it now is. */
async function sentEarly(keys: PdfUploadKeys): Promise<ProcessingItem | null> {
  const early = keys.early()
  if (!early) return null
  const first = !early.used
  early.used = true
  const stoppedBefore = early.stopped
  const id = await early.item
  if (early.stopped && !stoppedBefore) throw new DOMException('The upload was stopped.', 'AbortError')
  if (!id) return null
  const item = await getProcessingItem(id)
  if (first && item.status === 'ready' && item.revision !== UNTOUCHED) {
    // Somebody edited it in the queue meanwhile: that draft is theirs, and this form sends its own copy.
    keys.renew()
    return null
  }
  return item.status === 'ready' || importedWork(item) ? item : null
}

async function upload(file: PdfOrigin, keys: PdfUploadKeys, ofSource: boolean): Promise<ProcessingItem> {
  const sent = await sentEarly(keys)
  if (sent) return sent
  try {
    const { item, duplicates } = await send(file, keys.current())
    // The form could not show it before Create: the PDF came only now.
    if (item.status === 'ready' && duplicates.works.length && ofSource && keys.firstCopy()) {
      keys.setEarly({ item: Promise.resolve(item.id), used: false, stopped: false })
      throw new SameFileInLibrary(item.id)
    }
    if (item.status !== 'imported' || item.imported_work_id) return item
  } catch (error) {
    if (!(error instanceof PrksApiError) || error.code !== 'PROCESSING_ITEM_DELETED') throw error
  }
  // The item this key named was deleted from the queue, or its Work was:
  // nothing of this submit is left, so the PDF goes in again.
  return (await send(file, keys.renew())).item
}

function refusedItem(error: unknown, code: string): ProcessingItem | null {
  return error instanceof PrksApiError && error.code === code ? processingRefusal(error)?.item ?? null : null
}

/** Write the form's draft: the revision written, or the Work an import of this draft made. */
async function fill(item: ProcessingItem, keys: PdfUploadKeys, wanted: Wanted): Promise<number | string> {
  let written: ProcessingItem
  try {
    written = await fillProcessingItem(item.id, item.revision, wanted.draft)
  } catch (error) {
    const imported = refusedItem(error, 'PROCESSING_ITEM_IMPORTED')
    if (importedWork(imported)) return ours(imported as ProcessingItem, keys, wanted)
    // An earlier press wrote the draft and its answer was lost, or a queue edit moved the revision.
    const now = refusedItem(error, 'REVISION_CONFLICT')
    if (now?.status !== 'ready') throw error
    written = await fillProcessingItem(now.id, now.revision, wanted.draft)
  }
  keys.markDrafted({ wanted: JSON.stringify(wanted), revision: written.revision })
  return written.revision
}

let creating = 0

/**
 * The new Work's id. Every step repeats safely under the same upload key: a
 * submit pressed again after an unconfirmed answer finds the item it
 * uploaded, writes the draft again and gets the Work the first import made.
 */
export async function createWorkFromPdf(
  file: PdfOrigin, keys: PdfUploadKeys, draft: ProcessingDraftFill, people: readonly ProcessingNewPerson[] = [],
  savedFrom: SavedFrom | null = null,
  pages: readonly FurtherPage[] = [], sending: (number: number) => void = () => {},
): Promise<string> {
  let uploaded = false
  // Only this page knows the draft and the further files, also after the form was closed.
  creating += 1
  pageLeaveGuard().hold('create-work', () => creating > 0)
  try {
    sending(1)
    let item = await upload(file, keys, file instanceof SourcePdf || !!savedFrom)
    uploaded = true
    const pageItems: PageItem[] = []
    for (const one of pages) {
      sending(pageItems.length + 2)
      const { id } = await upload(one.file, one.keys, false)
      // It has a draft of this form when it was the first page at an earlier press.
      pageItems.push({ id, revision: one.keys.drafted()?.revision ?? 0 })
    }
    const wanted: Wanted = { draft, people, pages: pageItems, ...(savedFrom ? { savedFrom } : {}) }
    if (importedWork(item)) return await ours(item, keys, wanted)
    for (let rewrites = 0; ; rewrites += 1) {
      const written = await fill(item, keys, wanted)
      if (typeof written === 'string') return written
      try {
        // The form's draft, Folder, People and Tags: a change to any of them meanwhile refuses.
        return (await importProcessingItem(item.id, choice(written, wanted))).workId
      } catch (error) {
        const now = refusedItem(error, 'REVISION_CONFLICT')
        // Another tab edited the draft after this write: write the form's draft again, once.
        if (now?.status !== 'ready' || rewrites > 0) importedByAnother(error)
        item = now as ProcessingItem
      }
    }
  } catch (error) {
    noteFinalPrksTransportFailure(error)
    if (uploaded && error instanceof PrksApiError) keptUploads.add(error)
    throw error
  } finally {
    creating -= 1
    if (!creating) pageLeaveGuard().release('create-work')
  }
}
