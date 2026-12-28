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

/** A place not taken by then belongs to a navigation that did not happen. */
const WAIT_MS = 60_000
const HIT = 'notes-find-hit'

/** By tab, for a tab that waits in the background until the user goes to it. */
const inTabs = new Map<string, NotePlace>()
/** By file or free Note, for a pane that opens now. */
const expected = new Map<string, NotePlace & { until: number }>()

const PAGES = { work: 'works', person: 'people', note: 'notes' } as const

/** The address that the preview gives a link. It keeps the id as written, also one of a merged record. */
export function writtenHref(marker: string, href: string): string {
  const record = /^\[\[\s*(work|person|note):([WPN]-[0-9A-Za-z-]{1,64})\s*[|\]]/.exec(marker)
  return record ? `#/${PAGES[record[1] as keyof typeof PAGES]}/${encodeURIComponent(record[2]!)}` : href
}

/** The workspace follows a link that can have a place in a note, in a new tab in the background if it names one. */
export function expectNotePlaceOfLink(link: HTMLElement, tabId?: string): void {
  if (!link.dataset.prksNotePlace) return
  const place = JSON.parse(link.dataset.prksNotePlace) as NotePlace
  if (tabId) inTabs.set(tabId, place)
  else expected.set(place.ownerId, { ...place, until: Date.now() + WAIT_MS })
}

function takePlace(ownerId: string, tabId: string): NotePlace | null {
  const ofTab = inTabs.get(tabId)
  inTabs.delete(tabId)
  if (ofTab?.ownerId === ownerId) return ofTab
  const place = expected.get(ownerId)
  expected.delete(ownerId)
  return place && Date.now() <= place.until ? place : null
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

/** Shows the place that this note was opened for. */
export function showExpectedNotePlace(ownerId: string, tabId: string, editor: NoteEditor, workspace: Element): void {
  const place = takePlace(ownerId, tabId)
  if (!place) return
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
