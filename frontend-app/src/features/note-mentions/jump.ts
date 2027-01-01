import { ExpectedPlaces } from '../../route-surface/expected-places'
import { expectPlaceInFile } from '../places/open'
import { FOUND_FIELDS, type FoundPlace } from '../search/found-place'
import type { NoteEditor } from '../work/note-find'

/** A link in a note that the note shows when its file opens. */
export interface NotePlace {
  /** The file, or the free Note, that holds the link. */
  ownerId: string
  /** The link as written, and where it stood when the server read the note, in code points. */
  marker: string
  start: number
  /** The address that the preview gives the link, and which link with it this is in the note, from 0. */
  href: string
  nth: number
}

const HIT = 'notes-find-hit'

const notePlaces = new ExpectedPlaces<NotePlace>()
const foundPlaces = {
  pdf: new ExpectedPlaces<FoundPlace>(), transcript: new ExpectedPlaces<FoundPlace>(),
  transcription: new ExpectedPlaces<FoundPlace>(), place: new ExpectedPlaces<FoundPlace>(), region: new ExpectedPlaces<FoundPlace>(),
  book: new ExpectedPlaces<FoundPlace>(), text: new ExpectedPlaces<FoundPlace>(), notes: new ExpectedPlaces<FoundPlace>(),
}

const PAGES = { work: 'works', person: 'people', note: 'notes' } as const

/** The address that the preview gives a link. It keeps the id as written, also one of a merged record. */
export function writtenHref(marker: string, href: string): string {
  const record = /^\[\[\s*(work|person|note):([WPN]-[0-9A-Za-z-]{1,64})(?:#[^|\]]*)?\s*[|\]]/.exec(marker)
  return record ? `#/${PAGES[record[1] as keyof typeof PAGES]}/${encodeURIComponent(record[2]!)}` : href
}

const readPlace = (value: string | undefined) => (value ? JSON.parse(value) as unknown : null)

/** The workspace follows a link that can name a place in a file, in this tab. `waits`: a tab in the background. */
export function expectPlaceOfLink(link: HTMLElement, tabId?: string | null, waits = false): void {
  notePlaces.followed(readPlace(link.dataset.prksNotePlace) as NotePlace | null, tabId, waits)
  expectPlaceInFile(link, tabId, waits)
  const found = readPlace(link.closest<HTMLElement>('[data-prks-found]')?.dataset.prksFound) as FoundPlace | null
  for (const field of FOUND_FIELDS) {
    foundPlaces[field].followed(found?.field === field ? found : null, tabId, waits)
  }
}

/** The texts that the search found in the PDF of the file that opens in this tab. */
export function takeFoundInPdf(workId: string, tabId: string): readonly string[] | null {
  return foundPlaces.pdf.take(workId, tabId)?.texts ?? null
}

/** The name or the comment of a part of a picture that the search found. */
export function takeFoundRegion(workId: string, tabId: string): FoundPlace | null {
  return foundPlaces.place.take(workId, tabId) ?? foundPlaces.region.take(workId, tabId)
}

/** The same for the transcript of a recording, the transcription of pictures, or the text of an e-book or a text file. */
export function takeFoundInText(field: 'transcript' | 'transcription' | 'book' | 'text', workId: string, tabId: string): readonly string[] | null {
  return foundPlaces[field].take(workId, tabId)?.texts ?? null
}

/** Where the marker stands now: the one nearest to its old place, since the note can have changed. */
export function placeOf(text: string, marker: string, start: number): number | null {
  const wanted = Array.from(text.slice(0, start * 2)).slice(0, start).join('').length
  let best: number | null = null
  for (let at = text.indexOf(marker); at >= 0; at = text.indexOf(marker, at + 1)) {
    if (best === null || Math.abs(at - wanted) < Math.abs(best - wanted)) best = at
  }
  return best
}

function showInText(cm: NoteEditor['codemirror'], place: NotePlace): void {
  const at = placeOf(cm.getValue(), place.marker, place.start)
  if (at === null) return
  const end = cm.posFromIndex(at + place.marker.length)
  const mark = cm.markText(cm.posFromIndex(at), end, { className: HIT })
  cm.setCursor(end)
  const box = cm.charCoords(end, 'local')
  cm.scrollTo(null, (box.top + box.bottom - cm.getScrollInfo().clientHeight) / 2)
  // Focus would open the keyboard of a phone over the note.
  if (!window.matchMedia('(pointer: coarse)').matches) cm.focus()
  const clear = () => {
    mark.clear()
    cm.off('change', clear)
  }
  cm.on('change', clear)
}

function showInPreview(workspace: Element, place: NotePlace): void {
  const links = [...workspace.querySelectorAll('.editor-preview-active a.wiki-link-internal')].filter((link) => link.getAttribute('href') === place.href)
  const link = links[place.nth] ?? links[0]
  if (!link) return
  link.classList.add(HIT)
  link.scrollIntoView({ block: 'center' })
}

/** Shows the place that a note was opened for. */
export function showExpectedNotePlace(ownerId: string, tabId: string, editor: NoteEditor, workspace: Element): void {
  const place = notePlaces.take(ownerId, tabId)
  const found = foundPlaces.notes.take(ownerId, tabId)
  if (!place && !found) return
  workspace.dispatchEvent(new CustomEvent('prks:work-notes-reveal'))
  if (workspace.classList.contains('work-workspace--notes-collapsed')) {
    workspace.querySelector<HTMLElement>('[data-prks-role="work-notes-collapse-btn"]')?.click()
  }
  // The editor measures its lines once it is laid out.
  requestAnimationFrame(() => {
    if (!workspace.isConnected) return
    editor.codemirror.refresh()
    if (found) {
      workspace.querySelector('.work-notes-pane')?.dispatchEvent(new CustomEvent<readonly string[]>('prks-find', { detail: found.texts }))
    }
    if (!place) return
    if (editor.isPreviewActive()) showInPreview(workspace, place)
    else showInText(editor.codemirror, place)
  })
}
