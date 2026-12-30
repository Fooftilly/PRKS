import type { MapPlace, PicturePage, PlaceLink } from '../../api/pictures'
import { projectHref } from '../../routing/route-model'
import { prksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'
import { nameMatches } from '../name-filter'
import type { PagePlace } from '../places/open'
import { placeFragment } from '../places/place'

/** What the pages of the linked records read before is out of date. */
export function mapPlacesChanged(): void {
  void prksQueryClient().invalidateQueries({ queryKey: prksQueryKeys.mapPlaces.all() })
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

/** The region whose name or comment holds the first of the texts that one of them has. */
export function foundRegion(pages: readonly PicturePage[], texts: readonly string[]): PagePlace | null {
  for (const text of texts) {
    for (const [at, { regions }] of pages.entries()) {
      const region = regions.find(({ name, comment }) => nameMatches(`${name}\n${comment}`, text))
      if (region) return { kind: 'page', page: at + 1, region: region.id }
    }
  }
  return null
}
