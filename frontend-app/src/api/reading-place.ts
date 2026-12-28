import { prksApiRequest } from './http'
import type { ReadingPlace } from './generated/openapi'

/** Keeps the page that this account read `ageMs` ago; answers the place that PRKS keeps, which can be a newer one. */
export async function saveReadingPlace(assetId: string, page: number, ageMs: number): Promise<ReadingPlace> {
  return await prksApiRequest(`/api/assets/${encodeURIComponent(assetId)}/reading-place`, {
    method: 'PUT',
    body: JSON.stringify({ page, age_ms: ageMs }),
    // The last page is saved while the tab closes.
    keepalive: true,
  }) as ReadingPlace
}
