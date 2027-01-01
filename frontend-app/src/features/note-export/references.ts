import { CITATION_EXPORT_MAX, fetchCslItems, type CslItem } from '../../api/citations'
import { PrksApiError, prksApiRequest } from '../../api/http'
import { readPageLabels } from '../../api/page-labels'
import { incompleteItems, type IncompleteCitation } from '../citations/export'
import { shownLabels } from '../page-labels/model'
import type { NoteLink } from './source'

export interface Target {
  readonly work: string
  readonly page?: string
  readonly time?: string
}

export interface References {
  /** What each link cites; none for a link that only names something. */
  readonly targets: readonly (Target | null)[]
  readonly items: ReadonlyMap<string, CslItem>
  readonly incomplete: readonly IncompleteCitation[]
  /** Cited files whose PDF has no printed page numbers: their citations count the pages of the PDF. */
  readonly countedPages: readonly string[]
}

interface Place {
  readonly work: string
  readonly pageIndex?: number
  readonly lastPageIndex?: number
  readonly page?: string
  readonly pageCounted?: boolean
  readonly time?: string
}

async function orNothing<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read
  } catch (error) {
    if (error instanceof PrksApiError && error.status === 404) return null
    throw error
  }
}

async function placeOfAnnotation(id: string, file: string | undefined, signal: AbortSignal): Promise<Place | null> {
  const here = await window.prksLocatePdfAnnotation?.(id, file)
  if (here?.missing) return null
  if (here?.workId) {
    return { work: here.workId, ...(Number.isInteger(here.pageIndex) ? { pageIndex: here.pageIndex } : {}) }
  }
  // This read says why the place is not known.
  const answer = await orNothing(prksApiRequest(
    `/api/annotations/${encodeURIComponent(id)}`, { signal, ...(file ? { query: { work_id: file } } : {}) }))
  const { locations, named_work_id: named } = (answer ?? {}) as
    { locations?: { work_id?: unknown, page_index?: unknown }[], named_work_id?: unknown }
  const found = file ? locations?.find((row) => row.work_id === (named || file)) : locations?.[0]
  if (typeof found?.work_id !== 'string') return null
  return { work: found.work_id, ...(typeof found.page_index === 'number' ? { pageIndex: found.page_index } : {}) }
}

const placeKey = ({ annotation, file }: NoteLink) => `${annotation ?? ''}@${file ?? ''}`

/** One answer for each key, read once. */
async function readEach<T>(keys: Iterable<string>, signal: AbortSignal, read: (key: string) => Promise<T>): Promise<Map<string, T>> {
  const waiting = [...new Set(keys)]
  const answers = new Map<string, T>()
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let key = waiting.shift(); key !== undefined; key = waiting.shift()) {
      signal.throwIfAborted()
      answers.set(key, await read(key))
    }
  }))
  return answers
}

/** Reads what the links of a note cite. Only a note without files and highlights needs no connection. */
export async function readReferences(links: readonly NoteLink[], signal: AbortSignal): Promise<References> {
  const open = new Map(links.flatMap((link) => (link.annotation && !link.work ? [[placeKey(link), link] as const] : [])))
  const found = await readEach(open.keys(), signal, (key) => placeOfAnnotation(open.get(key)!.annotation!, open.get(key)!.file, signal))
  const places = links.map((link): Place | null => {
    const { work, pageIndex, lastPageIndex, page, pageCounted, time } = link
    return work ? { work, ...(pageIndex == null ? {} : { pageIndex }), ...(lastPageIndex == null ? {} : { lastPageIndex }), ...(page ? { page, pageCounted } : {}), ...(time ? { time } : {}) } : found.get(placeKey(link)) ?? null
  })
  const ids = [...new Set(places.flatMap((place) => (place ? [place.work] : [])))]
  const items = new Map<string, CslItem>()
  for (let at = 0; at < ids.length; at += CITATION_EXPORT_MAX) {
    for (const item of (await fetchCslItems(ids.slice(at, at + CITATION_EXPORT_MAX), signal)).items) items.set(item.id, item)
  }
  const labels = await readEach(
    places.flatMap((place) => (place?.pageIndex != null && items.has(place.work) ? [place.work] : [])), signal,
    async (id) => {
      const state = await orNothing(readPageLabels(id, signal))
      return state && shownLabels(state.ranges, state.page_count)
    })
  const counted = new Set<string>()
  const targets = places.map((place): Target | null => {
    if (!place || !items.has(place.work)) return null
    if (place.page && place.pageCounted) counted.add(place.work)
    if (place.page) return { work: place.work, page: place.page }
    if (place.pageIndex == null) return { work: place.work, ...(place.time ? { time: place.time } : {}) }
    const printed = [...new Set([place.pageIndex, place.lastPageIndex ?? place.pageIndex])].map((index) => {
      const label = labels.get(place.work)?.[index]?.trim()
      if (!label) counted.add(place.work)
      return label || String(index + 1)
    })
    return { work: place.work, page: [...new Set(printed)].join('–') }
  })
  return { targets, items, incomplete: incompleteItems([...items.values()]), countedPages: [...counted].map((id) => items.get(id)!.title ?? '') }
}
