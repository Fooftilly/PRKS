/** The tab Highlights beside Details: one panel for the note, or the open text field, of the focused pane. */
import { h, reactive, render, shallowRef, type InjectionKey, type Ref } from 'vue'
import { t } from '../../i18n'
import HighlightsPanel from './HighlightsPanel.vue'
import { insertIntoField } from './field'
import type { Highlight, HighlightsRecord } from './model'

const HOST_ID = 'panel-highlights'

export interface HighlightsPane {
  tabId?: unknown
  generation?: number
  getEntity?: (name: string) => unknown
  getResource?: (name: string) => unknown
  query?: (selector: string) => Element | null
}

/** The record of the page, for the text fields in it. */
export const highlightsRecordKey: InjectionKey<Readonly<Ref<HighlightsRecord | null>>> = Symbol('highlights-record')

/** A text field of a page that takes highlights while it is open. */
export interface HighlightsField {
  tabId: string
  element: HTMLTextAreaElement
  opener: () => HTMLElement | null | undefined
  record: HighlightsRecord
  name: string
  plain: boolean
  text: Readonly<Ref<string>>
  /** Whether the reader put the cursor into the field. */
  placed: () => boolean
  inserted: (at: 'caret' | 'end') => void
}

interface NoteResource {
  editor?: { value?: () => string } | null
}

const blank = () => ({ record: { type: 'work', id: '' } as HighlightsRecord, folderId: '', visible: false, note: '', plain: false, field: '' })
const view = reactive(blank())
const field = shallowRef<HighlightsField | null>(null)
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

/** The open field, when the panel shows the list for it and not for the note of another pane. */
function shownField(): HighlightsField | null {
  return field.value && String(pane?.tabId) === field.value.tabId ? field.value : null
}

/* A drawer closes over the text that it covers. Beside the page the list stays. */
function closeDrawer(): void {
  const covers = document.body.classList.contains('prks-right-panel-open')
  window.prksToggleRightPanelOverlay?.(false)
  if (covers) hideHighlightsFor(shownField())
}

function insert(markup: string): string {
  const into = shownField()
  if (into) {
    const at = insertIntoField(into.element, markup, into.placed(), !into.plain)
    if (at === 'full') return t('highlights.panel.tooLong')
    if (!at) return t('highlights.panel.textNotReady')
    into.inserted(at)
    closeDrawer()
    return ''
  }
  const owner = pane
  const at = owner ? (window.prksInsertNoteParagraphs?.(owner, markup) ?? '') : ''
  if (!at || !owner) return t('highlights.panel.notReady')
  if (at === 'end') owner.query?.('.work-workspace')?.dispatchEvent(new CustomEvent('prks:work-notes-at-end'))
  window.prksToggleRightPanelOverlay?.(false)
  return ''
}

function open(row: Highlight, event: MouseEvent): void {
  const intent = window.prksWorkspaceNavigationIntent?.(event) ?? 'current'
  if (!pane || intent === 'ignore') return
  const owner = pane
  if (intent !== 'background') closeDrawer()
  void window.prksShowHighlightBeside?.({ id: row.id, workId: row.work_id, pageIndex: row.page_index }, owner, intent)
}

function close(): void {
  const ended = shownField()
  const opener = ended?.opener()
  const at = document.activeElement
  hideHighlightsFor(ended)
  // A quote that was just inserted has put the cursor into the field.
  if (!at || at === document.body || at.closest('#right-panel')) opener?.focus({ preventScroll: true })
}

export function showHighlightsFor(next: HighlightsField): void {
  field.value = next
  window.prksShowHighlightsForField?.(next.tabId)
}

export function showsHighlightsFor(open: HighlightsField | null): boolean {
  return !!open && field.value === open
}

/** Ends the list of `ended` only: another field can have it by now. */
export function hideHighlightsFor(ended: HighlightsField | null): void {
  if (!ended || field.value !== ended) return
  field.value = null
  window.prksShowHighlightsForField?.(null)
}

function onNoteText(event: Event): void {
  const { tabId } = (event as CustomEvent<{ tabId: string }>).detail
  if (!view.visible || tabId !== String(pane?.tabId)) return
  clearTimeout(noteTimer)
  noteTimer = setTimeout(() => { if (pane) view.note = noteOf(pane) }, NOTE_MS)
}

/** Shows the highlights for the text of `owner`; without `visible` the panel keeps its place in the background. */
export function syncHighlightsPanel(owner: HighlightsPane | null, visible: boolean, focusSearch = false): void {
  const host = document.getElementById(HOST_ID)
  if (!host) return
  const work = owner?.getEntity?.('work') as { id?: unknown; folder_id?: unknown } | null | undefined
  pane = owner
  const mine = shownField()
  if (!mine && !work?.id) pane = null
  view.visible = visible && !!pane
  if (!pane) return
  if (mine) {
    Object.assign(view, { record: mine.record, folderId: '', plain: mine.plain, field: mine.name })
  } else {
    showNoteOf(pane, work)
  }
  if (!view.visible) return
  if (!panel) render(h(HighlightsPanelHost), host)
  if (focusSearch) panel?.focusSearch()
}

function showNoteOf(owner: HighlightsPane, work: { id?: unknown; folder_id?: unknown } | null | undefined): void {
  const shown = owner.getResource?.('workRouteProjection') as { effectiveWork?: { folder_id?: unknown } | null } | null | undefined
  Object.assign(view, {
    record: { type: 'work', id: String(work?.id) },
    folderId: String(shown?.effectiveWork?.folder_id ?? work?.folder_id ?? ''),
    note: noteOf(owner),
    plain: false,
    field: '',
  })
  if (!listening) {
    listening = true
    document.addEventListener('prks:work-notes-text', onNoteText)
  }
}

/* A render function reads the reactive view, so the panel follows it. */
const HighlightsPanelHost = {
  render: () => h(HighlightsPanel, {
    ...view,
    note: view.field ? (field.value?.text.value ?? '') : view.note,
    insert,
    open,
    close,
    ref: (instance: unknown) => { panel = instance as InstanceType<typeof HighlightsPanel> | null },
  }),
}

export function registerHighlightsPanelBridge(root: Window & typeof globalThis): void {
  root.prksVueSyncHighlightsPanel = syncHighlightsPanel
  root.prksVueEndHighlightsField = close
}

export function resetHighlightsPanelForTests(): void {
  const host = document.getElementById(HOST_ID)
  if (host) render(null, host)
  document.removeEventListener('prks:work-notes-text', onNoteText)
  listening = false
  pane = null
  field.value = null
  Object.assign(view, blank())
}
