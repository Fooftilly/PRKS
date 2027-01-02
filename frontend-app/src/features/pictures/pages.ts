import { reactive } from 'vue'
import type { ReadingPlace } from '../../api/generated/openapi'
import { readPages, type AnsweredPage, type PicturePage, type PictureRegion, type PicturesFrom, type PictureTours, type PlaceElsewhere, type PlaceLink } from '../../api/pictures'
import { takeTours } from './tours'

export interface WorkPictures {
  readonly pages: PicturePage[]
  /** Where the reader stopped, as the server knows it. */
  readonly left: ReadingPlace | null
  /** The library where the pages come from, or null for own pictures. */
  readonly from?: PicturesFrom | null
  readonly tours: PictureTours
}

/** One list for each file, so that two panes with the same file show the same pages. */
const open = new Map<string, PicturePage[]>()
/** The time of the newest list of pages that each file has shown. A page can keep an older time, that of its regions. */
const shownAt = new Map<string, number>()
/** The last answer of each file, when it was too old. */
const tooOld = new Map<string, readonly AnsweredPage[]>()

/** The records that were deleted while this page was open: a slow answer from before can still name them. */
const gone = new Set<string>()

// A restored backup can be older than what is shown: its pages count whatever their time.
window.prksBrowserScope?.subscribe?.((event) => {
  if (event.type !== 'epoch') return
  gone.clear()
  for (const workId of open.keys()) {
    shownAt.set(workId, 0)
    const pages = tooOld.get(workId)
    if (pages) putPages(workId, pages)
    shownAt.set(workId, 0)
  }
})

const newest = (pages: readonly AnsweredPage[]) => pages.reduce((time, { changed }) => Math.max(time, changed), 0)

/** Takes what the server answered, unless a newer answer is shown: the file can be read before a change and arrive after it. */
export function putPages(workId: string, pages: readonly AnsweredPage[]): PicturePage[] {
  let held = open.get(workId)
  if (!held) {
    held = reactive([])
    open.set(workId, held)
  } else if (newest(pages) < shownAt.get(workId)!) {
    // Its regions can still be newer: the later answer said nothing about them.
    const late = new Map(pages.map((page) => [page.asset_id, page]))
    held.forEach((page, at) => {
      const { regions, changed } = late.get(page.asset_id) ?? page
      if (regions && changed > page.changed) held![at] = withoutGone({ ...page, regions, changed })
    })
    tooOld.set(workId, pages)
    return held
  }
  tooOld.delete(workId)
  shownAt.set(workId, newest(pages))
  const shown = new Map(held.map((page) => [page.asset_id, page]))
  let complete = true
  const list = pages.map((page): PicturePage => {
    if (page.regions) return withoutGone({ ...page, regions: page.regions })
    const { regions, changed } = shown.get(page.asset_id) ?? { regions: [], changed: 0 }
    if (changed !== page.changed) complete = false
    // The time stays that of the regions: a page with regions that the user did not see cannot be deleted.
    return { ...page, regions, changed }
  })
  held.splice(0, held.length, ...list)
  if (!complete) void readPages(workId).then((all) => { if (all.length) putPages(workId, all) }, () => {})
  return held
}

/** A change in one file changed another one, which a pane can show, and which the device can hold. */
export function refreshOpenPages(workId: string): void {
  window.prksOfflineMarkEntityChanged?.('work', workId, { refill: true })
  // Without an answer the pane shows what it had, as after a change by another member.
  if (open.has(workId)) void readPages(workId).then((pages) => { if (pages.length) putPages(workId, pages) }, () => {})
}

/** A merge gave the links to one record to another. The maps that are open read theirs again. */
export function refreshOpenLinks(): void {
  for (const [workId, held] of open) {
    if (held.some(({ regions }) => regions.some(({ links, same }) => links.length || same.length))) refreshOpenPages(workId)
  }
}

/** A deleted record takes the links to it from the places of the maps that are open, and a deleted map its own places. */
export function forgetLinked(kind: PlaceLink['kind'], id: string): void {
  gone.add(`${kind} ${id}`)
  for (const held of open.values()) {
    held.forEach((page, at) => {
      const now = withoutGone(page)
      if (now !== page) held[at] = now
    })
  }
}

/** A backup gave deleted records back, and with a map its links to them. */
export function recordsBroughtBack(): void {
  gone.clear()
}

function withoutGone(page: PicturePage): PicturePage {
  const own = (link: PlaceLink) => gone.has(`${link.kind} ${link.id}`)
  const there = (place: PlaceElsewhere) => gone.has(`work ${place.work_id}`)
  if (!gone.size || !page.regions.some(({ links, same }) => links.some(own) || same.some(there))) return page
  return { ...page, regions: page.regions.map((region): PictureRegion => {
    const same = region.same.filter((place) => !there(place))
    return { ...region, links: region.links.filter((link) => !own(link)), same, same_total: region.same_total - region.same.length + same.length }
  }) }
}

/** The pages as the file's record brought them just now. */
export function picturesOfWork(work: Record<string, unknown>): WorkPictures | null {
  const pages = work.pictures as PicturePage[] | null | undefined
  if (!pages?.length) return null
  const workId = String(work.id ?? '')
  return {
    pages: putPages(workId, pages), tours: takeTours(workId, (work.picture_tours as PictureTours | null | undefined) ?? { tours: [], changes: 0 }), left: (work.reading_place as ReadingPlace | null | undefined) ?? null, from: (work.pictures_from as PicturesFrom | null | undefined) ?? null,
  }
}

export function moved<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list]
  next.splice(to, 0, ...next.splice(from, 1))
  return next
}
