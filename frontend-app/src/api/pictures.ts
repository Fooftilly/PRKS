import { PrksApiError, prksApiRequest } from './http'
import type { components } from './generated/openapi'

export type PicturePage = components['schemas']['PicturePage']
export type PictureSize = components['schemas']['PictureSize']
export type PageTurn = PicturePage['turn']

const path = (assetId: string) => `/api/assets/${encodeURIComponent(assetId)}/picture`

/** Another tab or member changed the pages first; `now` is what they are. */
export class PagesChanged extends Error {
  constructor(readonly now: PicturePage[]) {
    super('The pages changed.')
  }
}

export const smallPictureUrl = ({ asset_id: id, turn }: Pick<PicturePage, 'asset_id' | 'turn'>) => `${path(id)}/small?turn=${turn}`
export const pictureTileUrl = (assetId: string, level: number, column: number, row: number) => `${path(assetId)}/${level}/${column}/${row}`

export async function pictureSize(assetId: string, signal?: AbortSignal): Promise<PictureSize> {
  return await prksApiRequest(path(assetId), { signal }) as PictureSize
}

const arrangement = (pages: readonly PicturePage[]) => pages.map(({ asset_id, turn }) => ({ asset_id, turn }))

/** Order, turn and delete pages. The same request can be sent again. */
export async function arrangePages(workId: string, base: readonly PicturePage[], pages: readonly PicturePage[]): Promise<PicturePage[]> {
  try {
    const answer = await prksApiRequest(`/api/works/${encodeURIComponent(workId)}/pages`, {
      method: 'PUT', body: JSON.stringify({ base: arrangement(base), pages: arrangement(pages) }),
      readError: (payload) => (payload as { pages?: PicturePage[] } | null)?.pages ?? null,
    }) as { pages: PicturePage[] }
    return answer.pages
  } catch (error) {
    if (error instanceof PrksApiError && error.code === 'PAGES_CHANGED') throw new PagesChanged(error.detail as PicturePage[])
    throw error
  }
}

export async function readPages(workId: string): Promise<PicturePage[]> {
  const work = await prksApiRequest(`/api/works/${encodeURIComponent(workId)}`) as { pictures?: PicturePage[] | null }
  return work.pictures ?? []
}
