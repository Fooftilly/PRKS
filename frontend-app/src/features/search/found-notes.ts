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

export function isFoundNotes(value: unknown): value is FoundNotes {
  const found = value as Partial<FoundNotes> | null
  return !!found && typeof found === 'object' && Array.isArray(found.notes) && found.notes.every(isFoundNote) &&
    Number.isSafeInteger(found.total) && found.total! >= found.notes.length
}
