import { t } from '../../i18n'

interface NotesEditor {
  readonly codemirror: { setOption(name: string, value: unknown): void }
  value(): string
  isPreviewActive(): boolean
  togglePreview(): void
}

interface NotesSession {
  readonly editor?: NotesEditor
  readonly drafting?: boolean
  readonly saveError?: boolean
}

interface NotesPane {
  getResource?(kind: string): unknown
  query?(selector: string): Element | null
}

const readingSessions = new WeakSet<NotesSession>()
const lockedSessions = new WeakSet<NotesSession>()

function showUnsaved(pane: NotesPane, editor: NotesEditor | null): void {
  const wrap = pane.query?.('.work-notes-editor-wrap')
  wrap?.parentElement?.querySelector('[data-prks-role="notes-read-only"]')?.remove()
  if (!wrap || !editor) return
  const notice = document.createElement('div')
  notice.className = 'prks-inline-message prks-inline-message--warning'
  notice.dataset.prksRole = 'notes-read-only'
  notice.setAttribute('role', 'status')
  const text = document.createElement('span')
  text.textContent = t('libraryRole.notes.notSaved') + ' '
  const copy = document.createElement('button')
  copy.type = 'button'
  copy.className = 'prks-btn prks-btn--secondary prks-btn--sm'
  copy.textContent = t('libraryRole.notes.copy')
  copy.addEventListener('click', () => {
    void Promise.resolve(window.prksCopyTextToClipboard?.(editor.value())).then(
      () => { copy.textContent = t('common.status.copied') },
      () => { copy.textContent = t('common.status.copyFailed') },
    )
  })
  notice.append(text, copy)
  wrap.before(notice)
}

function unsavedNotes(notes: NotesSession | null | undefined): boolean {
  return !!notes && (notes.drafting === true || notes.saveError === true)
}

export function hasUnsavedNotes(ctx: unknown): boolean {
  return unsavedNotes((ctx as NotesPane).getResource?.('workNotes') as NotesSession | null | undefined)
}

/** Research Notes of a Reader: the preview, no typing, and a way to copy text that was not saved. */
export function applyNotesRole(ctx: unknown): void {
  const pane = ctx as NotesPane
  const notes = pane.getResource?.('workNotes') as NotesSession | null | undefined
  const editor = notes?.editor
  if (!notes || !editor) return
  const reader = window.prksLibraryReadOnly?.() === true
  const reading = reader || lockedSessions.has(notes)
  if (!reading && !readingSessions.has(notes)) return
  editor.codemirror.setOption('readOnly', reading)
  // Twice draws an open preview again, now without boxes to tick.
  const again = reading && editor.isPreviewActive()
  if (again || editor.isPreviewActive() !== reading) editor.togglePreview()
  if (again) editor.togglePreview()
  if (reading) readingSessions.add(notes)
  else readingSessions.delete(notes)
  showUnsaved(pane, reader && unsavedNotes(notes) ? editor : null)
}

/** The text of a record that was deleted can be read and copied. */
export function lockNotes(ctx: unknown, locked: boolean): void {
  const notes = (ctx as NotesPane).getResource?.('workNotes') as NotesSession | null | undefined
  if (!notes || locked === lockedSessions.has(notes)) return
  if (locked) lockedSessions.add(notes)
  else lockedSessions.delete(notes)
  applyNotesRole(ctx)
}
