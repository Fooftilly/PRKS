import { t } from '../../i18n'
import { countNoteMentions } from '../note-mentions/records'

export interface NoteIntentOwner {
  tabId?: string
  destroyed?: boolean
  isCurrent?: (generation: number) => boolean
}

const fresh = new Set<string>()

/** True once for a Note that this page just made: its title takes the focus. */
export function takeFreshNote(id: string): boolean {
  return fresh.delete(id)
}

export function noteHref(id: string): string {
  return `#/notes/${encodeURIComponent(id)}`
}

/** Makes an empty Note and opens it. */
export async function createNote(still: () => boolean, open: (hash: string) => void): Promise<void> {
  try {
    if (!window.prksCreateNoteDurably) throw new Error('Note editing is not available.')
    const { entity_id: id } = await window.prksCreateNoteDurably({ title: '', text: '' })
    if (!still()) return
    fresh.add(id)
    open(noteHref(id))
  } catch (error) {
    if (still()) await tell(t('notes.index.createFailed'), error)
  }
}

async function tell(title: string, error: unknown): Promise<void> {
  await window.prksAlertDialog?.({ title, message: error instanceof Error ? error.message : title })
}

export interface NoteIntents {
  create(): Promise<void>
  /** Asks, deletes, then sends this owner to the list. */
  remove(noteId: string, name: string): Promise<void>
}

export function browserNoteIntents(owner: NoteIntentOwner, generation: number): NoteIntents {
  const still = () => !owner.destroyed && owner.isCurrent?.(generation) === true
  const navigate = (hash: string, replace = false) =>
    window.prksNavigate?.(hash, { ...(owner.tabId ? { tabId: owner.tabId } : {}), ...(replace ? { replace } : {}) })
  return {
    create: () => createNote(still, navigate),
    async remove(noteId, name) {
      const mentions = await countNoteMentions('note', noteId)
      if (!still()) return
      const confirmed = await window.prksConfirmDestructive?.({
        title: t('notes.deleteConfirm.title'),
        message: [
          t('notes.deleteConfirm.message'),
          mentions ? t('notes.deleteConfirm.mentions', { count: mentions }) : '',
        ].filter(Boolean).join(' '),
        confirmLabel: t('notes.detail.delete'),
      })
      if (!confirmed || !still()) return
      try {
        if (!window.prksDeleteNoteDurably) throw new Error('Note editing is not available.')
        await window.prksDeleteNoteDurably(noteId, name)
      } catch (error) {
        if (still()) await tell(t('notes.detail.deleteFailed'), error)
        return
      }
      if (still()) navigate('#/notes', true)
    },
  }
}
