import { PrksApiError, prksApiRequest } from './http'
import { newRequestId } from './request-id'
import type { components } from './generated/openapi'

export type PicturePage = components['schemas']['PicturePage']
/** What a write answers. A page without `regions` is as the client has it, unless its `changed` differs. */
export type AnsweredPage = components['schemas']['AnsweredPage']
export type PictureSize = components['schemas']['PictureSize']
export type PageTurn = PicturePage['turn']
export type PictureRegion = components['schemas']['PictureRegion']
export type RegionDraft = components['schemas']['RegionDraft']
export type PlaceLink = components['schemas']['PlaceLink']
export type MapPlaces = components['schemas']['MapPlaces']
export type PlaceElsewhere = components['schemas']['PlaceElsewhere']
export type MapPlace = components['schemas']['MapPlace']
export type PageTranscription = components['schemas']['PageTranscription']

const asset = (assetId: string) => `/api/assets/${encodeURIComponent(assetId)}`
const path = (assetId: string) => `${asset(assetId)}/picture`

/** Another tab or member changed the pages, or the region, first; `now` is what the pages are. */
export class PagesChanged extends Error {
  constructor(readonly now: AnsweredPage[]) {
    super('The pages changed.')
  }
}

export const smallPictureUrl = ({ asset_id: id, turn }: Pick<PicturePage, 'asset_id' | 'turn'>) => `${path(id)}/small?turn=${turn}`
export const pictureTileUrl = (assetId: string, level: number, column: number, row: number) => `${path(assetId)}/${level}/${column}/${row}`

export async function pictureSize(assetId: string, signal?: AbortSignal): Promise<PictureSize> {
  return await prksApiRequest(path(assetId), { signal }) as PictureSize
}

/** The picture without the place where it was taken. Only a picture with `has_copy` has it. */
export function pictureCopyUrl(assetId: string): string {
  return `${path(assetId)}/copy`
}

/** Another transcription came first: `text` at `revision`. */
export class TranscriptionChanged extends PagesChanged {
  constructor(now: AnsweredPage[], readonly text: string, readonly revision: number) {
    super(now)
  }
}

let restores = 0
window.prksBrowserScope?.subscribe?.((event) => { if (event.type === 'epoch') restores += 1 })

/** The answer of a write. When a backup was restored before it came, nobody knows whether the library has the change, and what it says is of the old one. */
async function answerOf<T>(url: string, init: { method: string; body?: string; query?: Record<string, string> }): Promise<T> {
  const before = restores
  const answer = await prksApiRequest(url, { ...init, readError: (payload) => payload }).then((kept) => () => kept as T, (error: unknown) => () => { throw error })
  if (before !== restores) throw new Error('A backup was restored before the answer.')
  return answer()
}

type Conflict = { pages?: AnsweredPage[]; text?: string; revision?: number } | null

/** A write that answers all pages. The same request can be sent again. */
async function change(url: string, init: { method: string; body?: string; query?: Record<string, string> }): Promise<AnsweredPage[]> {
  try {
    return (await answerOf<{ pages: AnsweredPage[] }>(url, init)).pages
  } catch (error) {
    const now = error instanceof PrksApiError ? error.detail as Conflict : null
    if (!(error instanceof PrksApiError) || !now?.pages) throw error
    if (error.code === 'TRANSCRIPTION_CHANGED') throw new TranscriptionChanged(now.pages, now.text ?? '', now.revision ?? 0)
    if (error.code === 'PAGES_CHANGED' || error.code === 'REGION_CHANGED') throw new PagesChanged(now.pages)
    throw error
  }
}

const arrangement = (pages: readonly PicturePage[]) => pages.map(({ asset_id, turn }) => ({ asset_id, turn }))

/** Order, turn and delete pages. */
export function arrangePages(workId: string, base: readonly PicturePage[], pages: readonly PicturePage[]): Promise<AnsweredPage[]> {
  return change(`/api/works/${encodeURIComponent(workId)}/pages`, {
    method: 'PUT', body: JSON.stringify({ base: base.map(({ asset_id, turn, changed }) => ({ asset_id, turn, changed })), pages: arrangement(pages) }),
  })
}

export const newRegionId = (): string => `RG-${newRequestId().replace(/-/g, '').toUpperCase()}`

/** `revision` is null for a new region. */
export function saveRegion(assetId: string, { id, shape, points, color, name, comment, revision }: RegionDraft & { id: string }): Promise<AnsweredPage[]> {
  return change(`${asset(assetId)}/regions/${id}`, { method: 'PUT', body: JSON.stringify({ shape, points, color, name, comment, revision }) })
}

export function deleteRegion(assetId: string, { id, revision }: PictureRegion): Promise<AnsweredPage[]> {
  return change(`${asset(assetId)}/regions/${id}`, { method: 'DELETE', query: { revision: String(revision) } })
}

type PlaceTarget = Pick<PlaceLink, 'kind' | 'id'>
const placeLink = (assetId: string, regionId: string, { kind, id }: PlaceTarget) =>
  `${asset(assetId)}/regions/${regionId}/links/${kind}/${encodeURIComponent(id)}`

/** Lets a place lead to a record. */
export function addPlaceLink(assetId: string, regionId: string, target: PlaceTarget): Promise<AnsweredPage[]> {
  return change(placeLink(assetId, regionId, target), { method: 'PUT' })
}
export function removePlaceLink(assetId: string, regionId: string, target: PlaceTarget): Promise<AnsweredPage[]> {
  return change(placeLink(assetId, regionId, target), { method: 'DELETE' })
}

/** Says that the place is the same as `other`, or with null that no other is. */
export function putSamePlace(assetId: string, regionId: string, other: string | null): Promise<AnsweredPage[]> {
  return change(`${asset(assetId)}/regions/${regionId}/same`, { method: 'PUT', body: JSON.stringify({ region_id: other }) })
}

/** Every place by name. */
export async function readMapPlaces(): Promise<MapPlace[]> {
  const all = new Map<string, MapPlace>()
  for (let offset = 0; ;) {
    const { places, total } = await prksApiRequest('/api/map-places', { query: { offset: String(offset) } }) as MapPlaces
    for (const place of places) all.set(place.region_id, place)
    offset += places.length
    if (!places.length || offset >= total) return [...all.values()]
  }
}
/** At most `limit` places that lead to a record, or that are the same as the `place` of a region, behind the first `offset`, and how many there are. */
export async function readPlacesOf({ kind, id }: { readonly kind: PlaceTarget['kind'] | 'place'; readonly id: string }, limit: number, offset: number, signal?: AbortSignal): Promise<MapPlaces> {
  return await prksApiRequest('/api/map-places', { query: { kind, id, limit: String(limit), offset: String(offset) }, signal }) as MapPlaces
}

/** `revision` is 0 for the first text of a page. */
export function saveTranscription(assetId: string, text: string, revision: number): Promise<AnsweredPage[]> {
  return change(`${asset(assetId)}/transcription`, { method: 'PUT', body: JSON.stringify({ text, revision }) })
}

export const TRANSCRIPTIONS_AT_ONCE = 100

/** In the order of `pages`. An answer can end early: the pages after its last one are then asked for again. */
export async function readTranscriptions(workId: string, pages: readonly string[], signal: AbortSignal): Promise<PageTranscription[]> {
  return (await prksApiRequest(`/api/works/${encodeURIComponent(workId)}/transcriptions`, { signal, query: { pages: pages.join() } }) as { transcriptions: PageTranscription[] }).transcriptions
}

export async function readPages(workId: string): Promise<PicturePage[]> {
  for (;;) {
    const before = restores
    const work = await prksApiRequest(`/api/works/${encodeURIComponent(workId)}`) as { pictures?: PicturePage[] | null }
    if (before === restores) return work.pictures ?? []
  }
}
