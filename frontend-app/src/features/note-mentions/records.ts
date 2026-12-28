import { prksApiRequest, PrksApiError } from '../../api/http'
import type { NoteMentions } from '../../api/generated/openapi'

export type MentionedType = 'work' | 'person'

const isOccurrence = (value: unknown): boolean => {
  const row = value as Partial<NoteMentions['mentions'][number]['occurrences'][number]> | null
  return !!row && Number.isSafeInteger(row.start) && Number.isSafeInteger(row.end) &&
    typeof row.snippet === 'string' && Number.isSafeInteger(row.snippet_start)
}

function isNoteMentions(value: unknown): value is NoteMentions {
  const answer = value as Partial<NoteMentions> | null
  return !!answer && typeof answer.pending === 'boolean' && Array.isArray(answer.mentions) &&
    answer.mentions.every((row) => !!row && typeof row.work_id === 'string' && typeof row.title === 'string' &&
      Array.isArray(row.occurrences) && row.occurrences.length > 0 && row.occurrences.every(isOccurrence))
}

/** The notes that link to the record: the server's answer, or without a connection the last one this device read. */
export async function readNoteMentions(type: MentionedType, id: string, signal?: AbortSignal): Promise<NoteMentions> {
  const path = `/api/${type === 'work' ? 'works' : 'persons'}/${encodeURIComponent(id)}/note-mentions`
  const read = window.prksOfflineReadEntity
  const value = read
    ? (await read('note-mentions', `${type}:${id}`, path, {
        signal, domain: 'note-mentions', preferCacheWhenOffline: true, validate: isNoteMentions,
      })).value
    : await prksApiRequest(path, { signal })
  if (!isNoteMentions(value)) throw new PrksApiError('PRKS answered in an unexpected shape.', 200, 'invalid_response')
  return value
}

/** How many notes link to the record. Null when this device does not know. */
export async function countNoteMentions(type: MentionedType, id: string): Promise<number | null> {
  try {
    return (await readNoteMentions(type, id)).mentions.length
  } catch {
    return null
  }
}
