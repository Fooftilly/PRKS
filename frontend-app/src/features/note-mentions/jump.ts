import type { NoteEditor } from '../work/note-find'

/** A link in a note that the note shows when its file opens. */
export interface NotePlace {
  workId: string
  /** The link as written, and where it stood when the server read the note, in code points. */
  marker: string
  start: number
  /** The page that the link opens, and which link to that page it is in the note, from 0. */
  href: string
  nth: number
}

/** A place not taken by then belongs to a navigation that did not happen. */
const WAIT_MS = 60_000
const HIT = 'notes-find-hit'

let expected: (NotePlace & { until: number }) | null = null

export function expectNotePlace(place: NotePlace): void {
  expected = { ...place, until: Date.now() + WAIT_MS }
}

/** A link with a place in a note: opened in whatever pane, its file shows that place. */
export function expectNotePlaceOfLink(event: Event): void {
  const link = event.target instanceof Element ? event.target.closest<HTMLElement>('a[data-prks-note-place]') : null
  if (link) expectNotePlace(JSON.parse(link.dataset.prksNotePlace!) as NotePlace)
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
  const links = [...workspace.querySelectorAll('.editor-preview-active a')].filter((link) => link.getAttribute('href') === place.href)
  const link = links[place.nth] ?? links[0]
  if (!link) return
  link.classList.add(HIT)
  link.scrollIntoView({ block: 'center' })
}

/** Shows the place that the note of this file was opened for. */
export function showExpectedNotePlace(workId: string, editor: NoteEditor, workspace: Element): void {
  const place = expected
  if (!place || place.workId !== workId) return
  expected = null
  if (Date.now() > place.until) return
  if (workspace.classList.contains('work-workspace--notes-collapsed')) {
    workspace.querySelector<HTMLElement>('[data-prks-role="work-notes-collapse-btn"]')?.click()
  }
  // The editor measures its lines once it is laid out.
  requestAnimationFrame(() => {
    if (!workspace.isConnected) return
    editor.codemirror.refresh()
    if (editor.isPreviewActive()) showInPreview(workspace, place)
    else showInText(editor.codemirror, place)
  })
}
