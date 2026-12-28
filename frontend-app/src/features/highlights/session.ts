/** The tab Highlights beside Details: one panel for the file of the focused pane. */
import { h, reactive, render } from 'vue'
import HighlightsPanel from './HighlightsPanel.vue'
import type { Highlight } from './model'

const HOST_ID = 'panel-highlights'

export interface HighlightsPane {
  tabId?: unknown
  generation?: number
  getEntity?: (name: string) => unknown
  getResource?: (name: string) => unknown
  query?: (selector: string) => Element | null
}

interface NoteResource {
  editor?: { value?: () => string } | null
}

const view = reactive({ workId: '', folderId: '', visible: false, note: '' })
let pane: HighlightsPane | null = null
let panel: InstanceType<typeof HighlightsPanel> | null = null
let listening = false
let noteTimer: ReturnType<typeof setTimeout> | undefined

const NOTE_MS = 100

function noteOf(owner: HighlightsPane): string {
  const notes = owner.getResource?.('workNotes') as NoteResource | null | undefined
  const text = notes?.editor?.value?.()
  if (typeof text === 'string') return text
  const work = owner.getEntity?.('work') as { text_content?: unknown } | null | undefined
  return typeof work?.text_content === 'string' ? work.text_content : ''
}

function insert(markup: string): boolean {
  const owner = pane
  const at = owner ? (window.prksInsertNoteParagraphs?.(owner, markup) ?? '') : ''
  if (!at || !owner) return false
  if (at === 'end') owner.query?.('.work-workspace')?.dispatchEvent(new CustomEvent('prks:work-notes-at-end'))
  window.prksToggleRightPanelOverlay?.(false)
  return true
}

function open(row: Highlight, event: MouseEvent): void {
  const intent = window.prksWorkspaceNavigationIntent?.(event) ?? 'current'
  if (!pane || intent === 'ignore') return
  if (intent !== 'background') window.prksToggleRightPanelOverlay?.(false)
  void window.prksShowHighlightBeside?.({ id: row.id, workId: row.work_id, pageIndex: row.page_index }, pane, intent)
}

function onNoteText(event: Event): void {
  const { tabId } = (event as CustomEvent<{ tabId: string }>).detail
  if (!view.visible || tabId !== String(pane?.tabId)) return
  clearTimeout(noteTimer)
  noteTimer = setTimeout(() => { if (pane) view.note = noteOf(pane) }, NOTE_MS)
}

/** Shows the highlights for the note of `owner`; without `visible` the panel keeps its place in the background. */
export function syncHighlightsPanel(owner: HighlightsPane | null, visible: boolean, focusSearch = false): void {
  const host = document.getElementById(HOST_ID)
  if (!host) return
  const work = owner?.getEntity?.('work') as { id?: unknown; folder_id?: unknown } | null | undefined
  pane = work?.id ? owner : null
  view.visible = visible && !!pane
  if (!pane) return
  const shown = pane.getResource?.('workRouteProjection') as { effectiveWork?: { folder_id?: unknown } | null } | null | undefined
  view.workId = String(work?.id)
  view.folderId = String(shown?.effectiveWork?.folder_id ?? work?.folder_id ?? '')
  view.note = noteOf(pane)
  if (!listening) {
    listening = true
    document.addEventListener('prks:work-notes-text', onNoteText)
  }
  if (!view.visible) return
  if (!panel) {
    const node = h(HighlightsPanelHost)
    render(node, host)
  }
  if (focusSearch) panel?.focusSearch()
}

/* A render function reads the reactive view, so the panel follows it. */
const HighlightsPanelHost = {
  render: () => h(HighlightsPanel, {
    ...view,
    insert,
    open,
    ref: (instance: unknown) => { panel = instance as InstanceType<typeof HighlightsPanel> | null },
  }),
}

export function registerHighlightsPanelBridge(root: Window & typeof globalThis): void {
  root.prksVueSyncHighlightsPanel = syncHighlightsPanel
}

export function resetHighlightsPanelForTests(): void {
  const host = document.getElementById(HOST_ID)
  if (host) render(null, host)
  document.removeEventListener('prks:work-notes-text', onNoteText)
  listening = false
  pane = null
  Object.assign(view, { workId: '', folderId: '', visible: false, note: '' })
}
