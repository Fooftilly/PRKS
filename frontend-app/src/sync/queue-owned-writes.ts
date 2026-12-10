/**
 * Research Projects and Passages change in the browser only through queued
 * sync operations. A page request that writes one of their routes directly
 * would skip the durable queue, its conflict handling and its ACK merge, so
 * both request transports refuse it.
 */
const QUEUE_OWNED_ROUTE = /^\/api\/(?:projects|passages)(?:\/|$)|^\/api\/works\/[^/]+\/passages(?:\/|$)/

export const QUEUE_OWNED_WRITE_CODE = 'queue_owned_route'

/** True when `method` changes the record at `path` (a same-origin pathname) that only the queue writes. */
export function queueOwnedWrite(method: string, path: string): boolean {
  const verb = method.toUpperCase()
  return verb !== 'GET' && verb !== 'HEAD' && QUEUE_OWNED_ROUTE.test(path)
}
