import { createNoteEditor } from '../editor'
import type { NoteEditor, NoteEditorOptions } from '../types'

// jsdom has no layout.
Range.prototype.getClientRects = () => [] as unknown as DOMRectList

/** A real editor in the page, in `place` or at its end. */
export function openNoteEditor(text = '', options: Partial<NoteEditorOptions> = {}, place: Element = document.body): NoteEditor {
  const field = document.createElement('textarea')
  field.value = text
  place.append(field)
  return createNoteEditor({
    field,
    label: 'File notes',
    tools: [],
    previewHtml: (markdown) => markdown,
    showPreview: (preview, markdown) => { preview.textContent = markdown },
    ...options,
  })
}
