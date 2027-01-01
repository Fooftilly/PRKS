import { readPlacesOf, type PicturePage, type PictureRegion, type PlaceElsewhere, type PlaceLink } from '../../api/pictures'
import { projectHref } from '../../routing/route-model'
import { prksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'
import { forgetLinked, refreshOpenLinks } from './pages'
import type { PagePlace } from '../places/open'
import { placeFragment } from '../places/place'
import { foundOn, type FoundPlace } from '../search/found-place'

/** What the pages of the linked records read before is out of date. */
export function mapPlacesChanged(): void {
  void prksQueryClient().invalidateQueries({ queryKey: prksQueryKeys.mapPlaces.all() })
}

/** Two Works or two People became one: the places that led to the one lead to the other. */
export function mapPlacesMerged(): void {
  mapPlacesChanged()
  refreshOpenLinks()
}

/** The maps that show the same places as `regions`. A region names the first ones only: a promise when others must be asked for. */
export function mapsOfSame(regions: readonly PictureRegion[]): Set<string> | Promise<Set<string>> {
  const found = new Set<string>()
  const take = (places: readonly PlaceElsewhere[]) => { for (const { work_id: id } of places) found.add(id) }
  for (const { same } of regions) take(same)
  const more = regions.filter(({ same, same_total: total }) => same.length < total)
  if (!more.length) return found
  return Promise.all(more.map(async ({ id, same, same_total: total }) => {
    try {
      for (let offset = same.length; offset < total;) {
        const { places } = await readPlacesOf({ kind: 'place', id }, 100, offset)
        if (!places.length) return
        take(places)
        offset += places.length
      }
    } catch { /* Those that it named are told. */ }
  })).then(() => found)
}

const DELETED: Readonly<Record<string, PlaceLink['kind']>> = {
  DELETE_WORK: 'work', DELETE_PERSON: 'person', DELETE_CONCEPT: 'concept', DELETE_PROJECT: 'project',
}

/** A deleted map takes its places with it, and a deleted record the links to it. */
export function registerMapPlaces(target: Window): void {
  target.prksOfflineOnMergeLearned?.(mapPlacesMerged)
  target.prksSync?.subscribe?.((event) => {
    // The tab that sent the change gets the answer itself, the others get it relayed.
    const heard = event as { relayed?: unknown } | undefined
    const { acknowledged, operation, op } = (heard?.relayed ?? heard ?? {}) as { acknowledged?: unknown; operation?: unknown; op?: { entity_id?: unknown } }
    const kind = acknowledged ? DELETED[String(operation)] : undefined
    if (kind && typeof op?.entity_id === 'string') forgetLinked(kind, op.entity_id)
    if (kind === 'work') mapPlacesChanged()
  })
}

const workHref = (id: string) => `#/works/${encodeURIComponent(id)}`

/** What a link to a place needs: its map, and where the map opens. */
export const placeLinkOf = ({ work_id: id, page, region_id: region }: PlaceElsewhere) => ({
  href: workHref(id), 'data-prks-place': placeFragment({ kind: 'page', page, region }),
})

const RECORDS: Record<PlaceLink['kind'], { readonly icon: string; readonly href: (id: string) => string }> = {
  work: { icon: 'file', href: workHref },
  person: { icon: 'user', href: (id) => `#/people/${encodeURIComponent(id)}` },
  concept: { icon: 'lightbulb', href: (id) => `#/concepts/${encodeURIComponent(id)}` },
  project: { icon: 'telescope', href: (id) => projectHref(id) },
}
export const recordOf = ({ kind, id }: PlaceLink) => ({ icon: RECORDS[kind].icon, href: RECORDS[kind].href(id) })

/** The region whose name or comment the search found, or another one with these words when it is gone. */
export function foundRegion(pages: readonly PicturePage[], { texts, region }: Pick<FoundPlace, 'texts' | 'region'>): PagePlace | null {
  const all = pages.flatMap(({ regions }, at) => regions.map(({ id, name, comment }) => ({ page: at + 1, id, text: `${name}\n${comment}` })))
  const found = all.find(({ id }) => id === region) ?? all[foundOn(all.map(({ text }) => text), texts)]
  return found ? { kind: 'page', page: found.page, region: found.id } : null
}
