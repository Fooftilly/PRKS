import { prksApiRequest } from './http'
import type { ReadingPlace } from './generated/openapi'

/** Keeps the page that the account `userId` read `ageMs` ago; answers the place that PRKS keeps, which can be a newer one. */
export async function saveReadingPlace(assetId: string, userId: string, page: number, ageMs: number, signal?: AbortSignal): Promise<ReadingPlace> {
  return await prksApiRequest(`/api/assets/${encodeURIComponent(assetId)}/reading-place`, {
    method: 'PUT',
    signal,
    body: JSON.stringify({ user_id: userId, page, age_ms: ageMs }),
    // The last page is saved while the tab closes.
    keepalive: true,
  }) as ReadingPlace
}
