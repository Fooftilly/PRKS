import { t } from '../../i18n'
import { escapeNoteText } from './clipboard-markdown'
import { inNoteCode, type PasteEditor, type Position } from './note-paste'
import { PictureUnreadable, savePicture, type SavedPicture } from './pasted-picture'

interface Mark<Place> { find(): Place | undefined; clear(): void }

export interface PictureEditor extends PasteEditor {
  markText(from: Position, to: Position, options: object): Mark<{ from: Position; to: Position }>
  setBookmark(at: Position, options: { widget: HTMLElement }): Mark<Position>
  getRange(from: Position, to: Position): string
  replaceRange(text: string, from: Position, to: Position, origin: string): void
}

export interface PictureMessage { tone: 'neutral' | 'error'; text: string }

/** The pictures of a clipboard that has no text. Word processors and sheets also add a picture of the text. */
export function picturesIn(clipboard: DataTransfer | null): File[] {
  if (!clipboard || clipboard.getData('text/plain').trim()) return []
  return [...clipboard.files].filter((file) => file.type.startsWith('image/') || (!file.type && /\.(?:hei[cf]|avif|tiff?|jxl)$/i.test(file.name)))
}

/** Browsers name a copied picture "image.png". That name tells a reader nothing. */
function markdown(file: File, { url }: SavedPicture): string {
  const name = file.name.replace(/\.\w+$/, '')
  return `![${/^image$/i.test(name) ? '' : escapeNoteText(name).replace(/(?<!\\)[[\]]/g, '\\$&')}](${url})`
}

function failure(error: unknown): string {
  if (error instanceof PictureUnreadable) {
    return error.format ? t('work.notes.picture.format', { format: error.format }) : t('work.notes.picture.unreadable')
  }
  // Fetch has one TypeError for every lost connection.
  return error instanceof TypeError || !navigator.onLine ? t('work.notes.picture.offline') : t('work.notes.picture.failed')
}

const pixels = ({ width, height }: { width: number; height: number }) => `${width} × ${height}`

/**
 * Puts pictures into the note where they were pasted, as one change, once the Library has them.
 * `live` tells whether the editor still holds the note. `before` comes in front of them.
 */
export async function pastePictures(cm: PictureEditor, files: File[], live: () => boolean, before = ''): Promise<PictureMessage | null> {
  if (inNoteCode(cm, cm.getCursor('from'))) return { tone: 'error', text: t('work.notes.picture.code') }
  const selected = cm.getSelection()
  const replaced = selected ? cm.markText(cm.getCursor('from'), cm.getCursor('to'), {}) : null
  const widget = document.createElement('span')
  widget.className = 'notes-picture-wait'
  widget.setAttribute('role', 'status')
  widget.textContent = t('work.notes.picture.saving')
  const wait = cm.setBookmark(cm.getCursor('to'), { widget })
  const written: string[] = []
  const messages: string[] = []
  let failed = false
  try {
    for (const file of files) {
      const saved = await savePicture(file)
      written.push(markdown(file, saved))
      if (saved.smaller) {
        messages.push(t('work.notes.picture.smaller', { from: pixels(saved.smaller.from), to: pixels(saved.smaller.to) }))
      }
    }
  } catch (error) {
    // All or nothing: after a new paste of the same pictures none stands there twice.
    failed = true
    written.length = 0
    messages.splice(0, Infinity, failure(error))
  }
  const at = wait.find()
  let place = replaced?.find()
  // Text that was changed in the meantime stays.
  if (place && cm.getRange(place.from, place.to) !== selected) place = undefined
  replaced?.clear()
  wait.clear()
  // The mark is gone when other text took the place of the note, such as a recovered draft.
  if (!at || !live() || cm.isReadOnly()) return { tone: 'error', text: t('work.notes.picture.closed') }
  if (written.length) cm.replaceRange(before + written.join(' '), place?.from ?? at, place?.to ?? at, 'paste')
  return messages.length ? { tone: failed ? 'error' : 'neutral', text: messages.join(' ') } : null
}
