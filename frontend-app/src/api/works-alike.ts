/**
 * Typed client for `POST /api/works/alike` (#2245): the Works that look like
 * the one a form is adding. It is advice and changes nothing.
 */
import { PrksApiError, prksApiRequest } from './http'
import type { AlikeRequest, AlikeWork } from './generated/openapi'

export type { AlikeWork }
/** What a form holds so far. An empty field is not compared. */
export type AlikeProbe = Partial<AlikeRequest>

const MATCHES: readonly unknown[] = ['file', 'same', 'similar']

function isWork(value: unknown): value is AlikeWork {
  const one = value as Partial<Record<keyof AlikeWork, unknown>> | null
  if (!one || typeof one !== 'object') return false
  const folder = one.folder as { title?: unknown } | null
  return [one.id, one.title, one.author, one.year].every(text => typeof text === 'string')
    && MATCHES.includes(one.match) && (folder === null || typeof folder?.title === 'string')
}

export async function findAlikeWorks(probe: AlikeProbe, signal?: AbortSignal): Promise<AlikeWork[]> {
  const answer = await prksApiRequest('/api/works/alike', { method: 'POST', body: JSON.stringify(probe), signal })
  const works = (answer as { works?: unknown } | null)?.works
  if (!Array.isArray(works) || !works.every(isWork)) {
    throw new PrksApiError('PRKS answered the check in a form it cannot read.', 200, 'invalid_response')
  }
  return works
}
