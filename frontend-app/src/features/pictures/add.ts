import type { PicturePage } from '../../api/pictures'
import { readPages } from '../../api/pictures'
import { PrksApiError } from '../../api/http'
import { deleteProcessingItem, importPages, uploadProcessingItem, type ProcessingItem } from '../../api/processing-items'
import { newRequestId } from '../../api/request-id'
import { asKnown, fileKind } from '../add-source/file-kind'
import { isPictureType } from './formats'

/** The pictures among the files, each under its right content type, in the order of their names. */
export async function picturesOf(files: readonly File[]): Promise<{ pictures: File[]; others: File[] }> {
  const known = await Promise.all(files.map(async (file) => asKnown(file, await fileKind(file))))
  const pictures = known.filter((file) => isPictureType(file.type))
  return {
    // A file dialog and a drop give the files in an order of their own.
    pictures: pictures.sort((one, other) => one.name.localeCompare(other.name, undefined, { numeric: true, sensitivity: 'base' })),
    others: files.filter((_, at) => !isPictureType(known[at]!.type)),
  }
}

/** As many pictures as the server takes for one source. */
export const PAGES_MAX = 2000

/** The upload of one picture was refused for what is in it. */
export const pictureRefused = (error: unknown): boolean => error instanceof PrksApiError && !!error.code && /^PROCESSING_(NOT_THE_)?PICTURE/.test(error.code)

/** The pages are in the source, but the server did not tell what it has now. */
export class PagesNotRead extends Error {}

/** The pictures are on the server, but it did not tell whether they became pages. Only the same ones may be sent again. */
export class PagesUnsure extends Error {
  constructor(readonly sent: readonly ProcessingItem[]) { super() }
}

/** Adds pages at the end of a source of pictures: all of them, or none. */
export async function addPages(workId: string, files: readonly File[], sending: (number: number) => void): Promise<PicturePage[]> {
  const sent: ProcessingItem[] = []
  try {
    for (const file of files) {
      sending(sent.length + 1)
      sent.push((await uploadProcessingItem(file, newRequestId())).item)
    }
  } catch (error) {
    await drop(sent)
    throw error
  }
  return importSent(workId, sent)
}

/** Imports pictures that are on the server. The same ones again change nothing when they are pages already. */
export async function importSent(workId: string, sent: readonly ProcessingItem[]): Promise<PicturePage[]> {
  const pages = sent.map(({ id, revision }) => ({ id, revision }))
  try {
    await importPages(workId, pages).catch((error: unknown) => {
      if (!unanswered(error)) throw error
      return importPages(workId, pages)
    })
  } catch (error) {
    if (unanswered(error)) throw new PagesUnsure(sent)
    await drop(sent)
    throw error
  }
  return readPages(workId).catch(() => { throw new PagesNotRead() })
}

/** The server can have done what was asked, and its answer got lost. */
function unanswered(error: unknown): boolean {
  return !(error instanceof PrksApiError) || error.status === 0 || error.status >= 500
}

/** A revision: another member can have worked on one of them in Files for Processing. */
async function drop(sent: readonly ProcessingItem[]): Promise<void> {
  await Promise.all(sent.map(({ id, revision }) => deleteProcessingItem(id, revision).catch(() => undefined)))
}
