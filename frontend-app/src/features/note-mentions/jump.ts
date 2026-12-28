import type { NoteEditor } from '../work/note-find'

/** A link in a note that the note shows when its file opens. */
export interface NotePlace {
  workId: string
  /** The link as written, and where it stood when the server read the note, in code points. */
  marker: string
  start: number
  /** The address that the preview gives the link, and which link with it this is in the note, from 0. */
  href: string
  nth: number
}

/** A place not taken by then belongs to a navigation that did not happen. */
const WAIT_MS = 60_000
const HIT = 'notes-find-hit'

const expected = new Map<string, NotePlace & { until: number }>()

export function expectNotePlace(place: NotePlace, until = Date.now() + WAIT_MS): void {
  expected.set(place.workId, { ...place, until })
}

/** The address that the preview gives a link. It keeps the id as written, also one of a merged record. */
export function writtenHref(marker: string, href: string): string {
  const record = /^\[\[\s*(work|person):([WP]-[0-9A-Za-z-]{1,64})\s*[|\]]/.exec(marker)
  return record ? `#/${record[1] === 'work' ? 'works' : 'people'}/${encodeURIComponent(record[2]!)}` : href
}

/** A link with a place in a note: opened in whatever pane, its file shows that place. */
export function expectNotePlaceOfLink(event: Event): void {
  const link = event.target instanceof Element ? event.target.closest<HTMLElement>('a[data-prks-note-place]') : null
  const { button, ctrlKey, metaKey, shiftKey } = event as MouseEvent
  // Shift opens a window of its own, which knows nothing of this one.
  if (!link || shiftKey) return
  // The note of a tab in the background opens only when the user goes to that tab.
  const later = button === 1 || ctrlKey || metaKey
  expectNotePlace(JSON.parse(link.dataset.prksNotePlace!) as NotePlace, later ? Infinity : undefined)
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
  const place = expected.get(workId)
  if (!place) return
  expected.delete(workId)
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
