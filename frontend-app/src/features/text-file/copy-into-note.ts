import { t } from '../../i18n'
import { showCreated } from '../undo/undo'

/** The limits of a Note (`backend/domain/notes/rules.py`, `backend/domain/works/note_rules.py`). */
const MOST_BYTES = 32 * 1024 * 1024
const MOST_TITLE = 240
const CONTROL = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/g

export const fitsNote = (text: string) => text.length <= MOST_BYTES / 3 || new TextEncoder().encode(text).length <= MOST_BYTES

/** Makes a Note with the text. The file stays as it is. */
export async function copyIntoNote(title: string, text: string, tabId?: string): Promise<void> {
  if (!window.prksCreateNoteDurably) throw new Error(t('book.noteFailed'))
  const name = Array.from(title.replace(/\s+/g, ' ').trim()).slice(0, MOST_TITLE).join('')
  const { entity_id: id } = await window.prksCreateNoteDurably({ title: name, text: text.replace(CONTROL, '') })
  showCreated(t('book.noteMade', { title: name }), name, { label: t('book.openNote'), href: `#/notes/${encodeURIComponent(id)}`, tabId })
}
