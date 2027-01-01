import { prksApiRequest, PrksApiError } from '../../api/http'
import type { NoteMentions } from '../../api/generated/openapi'
import { prksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'

export type MentionedType = 'work' | 'person' | 'note'

const PATHS = { work: 'works', person: 'persons', note: 'notes' } as const satisfies Record<MentionedType, string>

const isOccurrence = (value: unknown): boolean => {
  const row = value as Partial<NoteMentions['mentions'][number]['occurrences'][number]> | null
  return !!row && Number.isSafeInteger(row.start) && Number.isSafeInteger(row.end) &&
    typeof row.snippet === 'string' && Number.isSafeInteger(row.snippet_start)
}

const isMention = (row: { title: unknown; occurrences: unknown }): boolean =>
  typeof row.title === 'string' && Array.isArray(row.occurrences) && row.occurrences.length > 0 && row.occurrences.every(isOccurrence)

function isNoteMentions(value: unknown): value is NoteMentions {
  const answer = value as Partial<NoteMentions> | null
  return !!answer && typeof answer.pending === 'boolean' && Array.isArray(answer.mentions) &&
    answer.mentions.every((row) => !!row && typeof row.work_id === 'string' && isMention(row)) &&
    Array.isArray(answer.notes) && answer.notes.every((row) => !!row && typeof row.note_id === 'string' && isMention(row))
}

/** The notes that link to the record: the server's answer, or without a connection the last one this device read. */
export async function readNoteMentions(type: MentionedType, id: string, signal?: AbortSignal): Promise<NoteMentions> {
  const path = `/api/${PATHS[type]}/${encodeURIComponent(id)}/note-mentions`
  const read = window.prksOfflineReadEntity
  const value = read
    ? (await read('note-mentions', `${type}:${id}`, path, {
        signal, domain: 'note-mentions', preferCacheWhenOffline: true, validate: isNoteMentions,
      })).value
    : await prksApiRequest(path, { signal })
  if (!isNoteMentions(value)) throw new PrksApiError('PRKS answered in an unexpected shape.', 200, 'invalid_response')
  return value
}

const readers = new Set<() => void>()

/** Calls `read` each time the links to a record can have changed. */
export function onNoteMentionsChanged(read: () => void): () => void {
  readers.add(read)
  return () => readers.delete(read)
}

/** What was read before is out of date: a section on the screen reads again, the others are dropped. */
export function noteMentionsChanged(): void {
  prksQueryClient().removeQueries({ queryKey: prksQueryKeys.noteMentions.all(), type: 'inactive' })
  for (const read of readers) read()
}

const COUNT_TRIES = 4
const COUNT_AGAIN_MS = 500

/** How many notes link to the record. Null when this device does not know, or while a saved note waits for its index. */
export async function countNoteMentions(type: MentionedType, id: string): Promise<number | null> {
  try {
    for (let tries = 1; ; tries += 1) {
      const answer = await readNoteMentions(type, id)
      if (!answer.pending) return answer.mentions.length + answer.notes.length
      if (tries === COUNT_TRIES) return null
      await new Promise((done) => setTimeout(done, COUNT_AGAIN_MS))
    }
  } catch {
    return null
  }
}
