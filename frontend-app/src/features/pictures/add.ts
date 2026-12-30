import type { PicturePage } from '../../api/pictures'
import { readPages } from '../../api/pictures'
import { deleteProcessingItem, getProcessingItem, importPages, newUploadKey, uploadProcessingItem, type ProcessingItem } from '../../api/processing-items'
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

/** The pages are in the source, but the server did not tell what it has now. */
export class PagesNotRead extends Error {}

/** Adds pages at the end of a source of pictures: all of them, or none. */
export async function addPages(workId: string, files: readonly File[], sending: (number: number) => void): Promise<PicturePage[]> {
  const sent: ProcessingItem[] = []
  try {
    for (const file of files) {
      sending(sent.length + 1)
      sent.push((await uploadProcessingItem(file, newUploadKey())).item)
    }
    await importPages(workId, sent.map(({ id }) => id))
  } catch (error) {
    // The answer of an import that went well can get lost. Another member can also have taken one of the pictures.
    const now = sent.length === files.length ? await Promise.all(sent.map(({ id }) => getProcessingItem(id).catch(() => null))) : []
    if (!now.length || !now.every((item) => item?.status === 'imported' && item.imported_work_id === workId)) {
      // A revision: another member can have worked on one of them in Files for Processing.
      await Promise.all(sent.map(({ id, revision }) => deleteProcessingItem(id, revision).catch(() => undefined)))
      throw error
    }
  }
  return readPages(workId).catch(() => { throw new PagesNotRead() })
}
