import { parseServerInstant } from '../../domain/server-time'
import { formatters, t } from '../../i18n'
import { keyHas, nameFilterKey, nameMatches } from '../name-filter'
import type { NoteRow } from './records'

const DAY_MS = 24 * 3600 * 1000

export function noteName(note: { title?: string; text?: string; excerpt?: string }): string {
  return window.prksNoteName?.(note) ?? note.title ?? ''
}

const plain = (text: string) => window.prksPlainNoteText?.(text) ?? text

/** Title and start of the text, or `found` by the server in the rest of it. */
export function matchesNote(note: NoteRow, query: string, found: ReadonlySet<string> | null): boolean {
  const key = nameFilterKey(query.trim())
  return !key || nameMatches(noteName(note), query) || keyHas(nameFilterKey(plain(note.excerpt)), key) ||
    found?.has(note.id) === true
}

export function noteChanged(note: Pick<NoteRow, 'updated_at'>): string {
  const at = parseServerInstant(note.updated_at)
  if (!at) return ''
  const recent = Math.abs(Date.now() - at.getTime()) < DAY_MS
  return recent ? formatters().relativeTime(at) : formatters().date(at)
}

/** When it changed, and how its text starts. A Note without a title is called by that start already. */
export function noteMeta(note: NoteRow): string[] {
  const start = note.title.trim() ? plain(note.excerpt) : ''
  return [noteChanged(note) && t('notes.index.changed', { when: noteChanged(note) }), start].filter(Boolean)
}
