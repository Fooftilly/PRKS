import { downloadFile } from '../citations/export'
import { loadCitationResources } from '../citations/engine'
import { buildDocument, type NoteDocument } from './document'
import { writeDocx } from './docx'
import { writeOdt } from './odt'
import { readPictures } from './pictures'
import { readReferences, type References } from './references'
import { readNote, type DocumentSource, type ReadNote } from './source'

export const DOCUMENT_FORMATS = ['docx', 'odt', 'md'] as const
export type DocumentFormat = (typeof DOCUMENT_FORMATS)[number]

export interface CheckedNote {
  readonly source: DocumentSource
  readonly note: ReadNote
  readonly references: References
}

export async function checkNote(source: DocumentSource, signal: AbortSignal): Promise<CheckedNote> {
  const note = readNote(source)
  return { source, note, references: await readReferences(note.links, signal) }
}

function fileName(title: string, format: DocumentFormat): string {
  const name = title.replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+|[. ]+$/g, '')
  return `${Array.from(name).slice(0, 100).join('').trim() || 'note'}.${format}`
}

const WRITERS: Readonly<Record<DocumentFormat, { readonly type: string, readonly write: (document: NoteDocument) => BlobPart }>> = {
  docx: { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', write: writeDocx },
  odt: { type: 'application/vnd.oasis.opendocument.text', write: writeOdt },
  md: { type: 'text/markdown;charset=utf-8', write: ({ markdown }) => markdown },
}

export interface SaveChoices {
  readonly format: DocumentFormat
  readonly style: string
  readonly bibliography: boolean
}

/** Saves the document as a file on this device. */
export function saveDocument(document: NoteDocument, format: DocumentFormat, name = document.title): void {
  const { type, write } = WRITERS[format]
  downloadFile(fileName(name, format), write(document), type)
}

/** Saves the note as a file on this device. Returns the number of pictures that are not in the file. */
export async function saveNote(checked: CheckedNote, choices: SaveChoices, signal: AbortSignal): Promise<number> {
  const { source, note, references } = checked
  const resources = references.items.size ? await loadCitationResources(choices.style) : null
  const { pictures, lost } = await readPictures(note.pictures, signal)
  signal.throwIfAborted()
  saveDocument(buildDocument(source.title, note, references, resources, pictures, choices.bibliography), choices.format)
  return lost
}
