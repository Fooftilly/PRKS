import type { MapPlace, PicturePage, PlaceLink } from '../../api/pictures'
import { projectHref } from '../../routing/route-model'
import { prksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'
import type { PagePlace } from '../places/open'
import { placeFragment } from '../places/place'
import { foundOn } from '../search/found-place'

/** What the pages of the linked records read before is out of date. */
export function mapPlacesChanged(): void {
  void prksQueryClient().invalidateQueries({ queryKey: prksQueryKeys.mapPlaces.all() })
}

/** A deleted map takes its places with it. */
export function registerMapPlaces(target: Window): void {
  target.prksSync?.subscribe?.((event) => {
    // The tab that sent the change gets the answer itself, the others get it relayed.
    const heard = event as { relayed?: unknown } | undefined
    const { acknowledged, operation } = (heard?.relayed ?? heard ?? {}) as { acknowledged?: unknown; operation?: unknown }
    if (acknowledged && operation === 'DELETE_WORK') mapPlacesChanged()
  })
}

const workHref = (id: string) => `#/works/${encodeURIComponent(id)}`

/** What a link to a place needs: its map, and where the map opens. */
export const placeLinkOf = ({ work_id: id, page, region_id: region }: MapPlace) => ({
  href: workHref(id), 'data-prks-place': placeFragment({ kind: 'page', page, region }),
})

const RECORDS: Record<PlaceLink['kind'], { readonly icon: string; readonly href: (id: string) => string }> = {
  work: { icon: 'file', href: workHref },
  person: { icon: 'user', href: (id) => `#/people/${encodeURIComponent(id)}` },
  concept: { icon: 'lightbulb', href: (id) => `#/concepts/${encodeURIComponent(id)}` },
  project: { icon: 'telescope', href: (id) => projectHref(id) },
}
export const recordOf = ({ kind, id }: PlaceLink) => ({ icon: RECORDS[kind].icon, href: RECORDS[kind].href(id) })

/** The region whose name or comment the search found. */
export function foundRegion(pages: readonly PicturePage[], wanted: readonly string[]): PagePlace | null {
  const all = pages.flatMap(({ regions }, at) => regions.map(({ id, name, comment }) => ({ page: at + 1, id, text: `${name}\n${comment}` })))
  const found = all[foundOn(all.map(({ text }) => text), wanted)?.at ?? -1]
  return found ? { kind: 'page', page: found.page, region: found.id } : null
}
