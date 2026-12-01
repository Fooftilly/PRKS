/**
 * Typed client for `POST /api/works/lookup` (#1597): one DOI or ISBN, looked
 * up by the PRKS server at one public service. It saves nothing; the editor
 * shows the answer for review first.
 */
import { PrksApiError, prksApiRequest } from './http'
import type { ImportedFields, LookupResult } from './generated/openapi'

export type { ImportedFields, LookupResult }
export type LookupKind = 'doi' | 'isbn'

/** The service each kind asks: `SERVICES` in `backend/domain/works/lookup.py`. */
export const LOOKUP_SERVICES: Record<LookupKind, { name: string; host: string }> = {
  doi: { name: 'Crossref', host: 'api.crossref.org' },
  isbn: { name: 'Open Library', host: 'openlibrary.org' },
}

/** The fields a lookup may answer, in the order the review lists them. */
export const LOOKUP_FIELDS = [
  'title', 'author_text', 'doc_type', 'year', 'published_date', 'journal', 'publisher', 'location',
  'edition', 'volume', 'issue', 'pages', 'isbn', 'doi', 'abstract',
] as const
export type LookupField = (typeof LOOKUP_FIELDS)[number]

const READ_ERROR = 'PRKS answered the lookup in a form it cannot read.'

export function parseLookupResult(payload: unknown): LookupResult {
  if (payload == null || typeof payload !== 'object') throw new PrksApiError(READ_ERROR, 200, 'invalid_response')
  const record = payload as Record<string, unknown>
  const service = record.service as Record<string, unknown> | null
  const fields = record.fields as Record<string, unknown> | null
  if ((record.kind !== 'doi' && record.kind !== 'isbn') || !service || typeof service.name !== 'string'
    || typeof service.host !== 'string' || !fields || typeof fields !== 'object'
    || typeof fields.title !== 'string' || typeof fields.doc_type !== 'string'
    || !Object.values(fields).every((value) => typeof value === 'string')) {
    throw new PrksApiError(READ_ERROR, 200, 'invalid_response')
  }
  return record as unknown as LookupResult
}

/** One request to PRKS, which sends one request to the service. */
export async function lookupMetadata(kind: LookupKind, value: string, signal?: AbortSignal): Promise<LookupResult> {
  return parseLookupResult(await prksApiRequest('/api/works/lookup', {
    method: 'POST',
    body: JSON.stringify({ kind, value }),
    signal,
  }))
}
