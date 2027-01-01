import { prksApiRequest, PrksApiError } from './http'

export interface FoundNote {
  readonly kind: 'note' | 'work'
  readonly id: string
  readonly title: string
  /** The start of the text, which names a note without a title. */
  readonly excerpt: string
  /** The line that holds the words. Empty when only the title or several lines together hold them. */
  readonly text: string
  readonly in_text: boolean
}

export interface FoundNotes {
  readonly notes: readonly FoundNote[]
  readonly total: number
}

function isFoundNote(value: unknown): value is FoundNote {
  const note = value as Partial<FoundNote> | null
  return !!note && typeof note === 'object' && (note.kind === 'note' || note.kind === 'work') && typeof note.id === 'string' && note.id !== '' &&
    typeof note.title === 'string' && typeof note.excerpt === 'string' && typeof note.text === 'string' && typeof note.in_text === 'boolean'
}

function isFoundNotes(value: unknown): value is FoundNotes {
  const found = value as Partial<FoundNotes> | null
  return !!found && typeof found === 'object' && Array.isArray(found.notes) && found.notes.every(isFoundNote) &&
    Number.isSafeInteger(found.total) && found.total! >= found.notes.length
}

/** The most notes that one answer holds. */
export const MAX_FOUND_NOTES = 200

/** A part of the free Notes and the notes of files that a search with bangs finds. `any`: it is a search in all fields. */
export async function fetchFoundNotes(search: string, any: boolean, part: { limit: number; offset: number }, signal: AbortSignal): Promise<FoundNotes> {
  const answer = await prksApiRequest('/api/search/notes', { query: { q: search, ...(any ? { any: '1' } : {}), limit: String(part.limit), offset: String(part.offset) }, signal })
  if (!isFoundNotes(answer)) throw new PrksApiError('The notes could not be read.', 200, 'invalid_response')
  return answer
}
