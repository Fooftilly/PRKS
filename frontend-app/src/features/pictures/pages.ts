import { reactive } from 'vue'
import type { ReadingPlace } from '../../api/generated/openapi'
import { readPages, type PicturePage, type PicturesFrom } from '../../api/pictures'

export interface WorkPictures {
  readonly pages: PicturePage[]
  /** Where the reader stopped, as the server knows it. */
  readonly left: ReadingPlace | null
  /** The library where the pages come from, or null for own pictures. */
  readonly from?: PicturesFrom | null
}

/** One list for each file, so that two panes with the same file show the same pages. */
const open = new Map<string, PicturePage[]>()

const newest = (pages: readonly PicturePage[]) => pages.reduce((time, { changed }) => Math.max(time, changed), 0)

/** Takes what the server answered, unless a newer answer is shown: the file can be read before a change and arrive after it. */
export function putPages(workId: string, pages: readonly PicturePage[]): PicturePage[] {
  const held = open.get(workId)
  if (!held) {
    const list = reactive([...pages])
    open.set(workId, list)
    return list
  }
  if (newest(pages) < newest(held)) return held
  held.splice(0, held.length, ...pages)
  return held
}

/** A change in one file changed another one, which a pane can show, and which the device can hold. */
export function refreshOpenPages(workId: string): void {
  window.prksOfflineMarkEntityChanged?.('work', workId, { refill: true })
  // Without an answer the pane shows what it had, as after a change by another member.
  if (open.has(workId)) void readPages(workId).then((pages) => { if (pages.length) putPages(workId, pages) }, () => {})
}

/** The pages as the file's record brought them just now. */
export function picturesOfWork(work: Record<string, unknown>): WorkPictures | null {
  const pages = work.pictures as PicturePage[] | null | undefined
  if (!pages?.length) return null
  return { pages: putPages(String(work.id ?? ''), pages), left: (work.reading_place as ReadingPlace | null | undefined) ?? null, from: (work.pictures_from as PicturesFrom | null | undefined) ?? null }
}

export function moved<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list]
  next.splice(to, 0, ...next.splice(from, 1))
  return next
}
