import { reactive } from 'vue'
import type { ReadingPlace } from '../../api/generated/openapi'
import type { PicturePage } from '../../api/pictures'

export interface WorkPictures {
  readonly pages: PicturePage[]
  /** Where the reader stopped, as the server knows it. */
  readonly left: ReadingPlace | null
}

/** One list for each file, so that two panes with the same file show the same pages. `read`: the last answer, also one that was too old. */
const open = new Map<string, { readonly pages: PicturePage[]; read: readonly PicturePage[]; time: number }>()

const replace = (pages: PicturePage[], by: readonly PicturePage[]) => pages.splice(0, pages.length, ...by)

// A restored backup can be older than what is shown: its pages count whatever their time.
window.prksBrowserScope?.subscribe?.((event) => {
  if (event.type !== 'epoch') return
  for (const held of open.values()) {
    replace(held.pages, held.read)
    held.time = 0
  }
})

const newest = (pages: readonly PicturePage[]) => pages.reduce((time, { placed }) => Math.max(time, placed), 0)

/** Takes what the server answered, unless a newer answer is shown: the file can be read before a change and arrive after it. */
export function putPages(workId: string, pages: readonly PicturePage[]): PicturePage[] {
  const held = open.get(workId)
  const time = newest(pages)
  if (!held) {
    const list = reactive([...pages])
    open.set(workId, { pages: list, read: pages, time })
    return list
  }
  held.read = pages
  if (time < held.time) return held.pages
  held.time = time
  replace(held.pages, pages)
  return held.pages
}

/** The pages as the file's record brought them just now. */
export function picturesOfWork(work: Record<string, unknown>): WorkPictures | null {
  const pages = work.pictures as PicturePage[] | null | undefined
  if (!pages?.length) return null
  return { pages: putPages(String(work.id ?? ''), pages), left: (work.reading_place as ReadingPlace | null | undefined) ?? null }
}

export function moved<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list]
  next.splice(to, 0, ...next.splice(from, 1))
  return next
}
