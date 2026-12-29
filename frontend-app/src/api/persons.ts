/** `GET /api/persons` for a write that depends on it: a failed read is an error, never an empty list. */
import { PrksApiError, prksApiRequest } from './http'
import type { PersonRow } from '../features/create-forms/new-file/runtime'

export async function readPersons(signal?: AbortSignal): Promise<PersonRow[]> {
  const answer = await prksApiRequest('/api/persons', { signal })
  if (!Array.isArray(answer) || !answer.every((row: { id?: unknown } | null) => typeof row?.id === 'string')) {
    throw new PrksApiError('PRKS answered with people it cannot read.', 200, 'invalid_response')
  }
  return answer as PersonRow[]
}
