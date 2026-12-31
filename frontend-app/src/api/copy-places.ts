/** Typed client for `GET /api/works/copy-places`: where the Library's paper copies are. */
import { PrksApiError, prksApiRequest } from './http'

export async function readCopyPlaces(signal?: AbortSignal): Promise<string[]> {
  const answer = await prksApiRequest('/api/works/copy-places', { signal })
  const places = (answer as { places?: unknown } | null)?.places
  if (!Array.isArray(places) || !places.every((place) => typeof place === 'string')) {
    throw new PrksApiError('PRKS answered with places it cannot read.', 200, 'invalid_response')
  }
  return places
}
