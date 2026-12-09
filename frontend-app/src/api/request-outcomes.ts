/**
 * The close of a keyed request whose answer was lost (#822).
 *
 * The first writer of the key's outcome wins: a request that committed first
 * makes the close answer `committed` with that request's answer; a close
 * that comes first makes the request refuse and commit nothing. After a
 * close the outcome is final.
 */
import { PrksApiError, prksApiRequest } from './http'

export type ClosedRequest = { outcome: 'committed'; response: unknown } | { outcome: 'closed' }

const CLOSE_ERROR = 'Could not confirm the earlier request.'

export async function closeRequestKey(key: string): Promise<ClosedRequest> {
  const payload = await prksApiRequest(`/api/request-outcomes/${encodeURIComponent(key)}/close`, { method: 'POST' })
  const record = payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>) : null
  if (record?.request_key === key && record.outcome === 'closed') return { outcome: 'closed' }
  if (record?.request_key === key && record.outcome === 'committed') return { outcome: 'committed', response: record.response }
  throw new PrksApiError(CLOSE_ERROR, 200, 'invalid_response')
}
