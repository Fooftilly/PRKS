import { createVNode, shallowRef, type ShallowRef } from 'vue'
import {
  presentRouteSurface,
  registerEarlyRoutePresenter,
  registerRouteWindowBridge,
  type RouteSurfaceOwner,
} from '../../route-surface/lifecycle'
import { startNotesEditor, type NotesEditorOwner } from '../work/notes-editor'
import { presentWorkResearchNotes } from '../work/research-note-session'
import { recordOpener } from '../../app-shell/create-record'
import { browserNoteIntents, createNote, noteHref, type NoteIntentOwner } from './intents'
import type { PaneEditor } from './links'
import NoteRoute from './NoteRoute.vue'
import NotesIndexRoute from './NotesIndexRoute.vue'
import { noteRecords, readNoteForPage, type NotePageRead } from './records'
import type { NoteDetailRouteInstance, NotesIndexRouteInstance } from './route'

type Classic = (...args: unknown[]) => unknown

function classic(name: string): Classic | null {
  const fn = (globalThis as Record<string, unknown>)[name]
  return typeof fn === 'function' ? (fn as Classic) : null
}

const NOTES_FEATURE = 'notes'
const NOTE_DETAIL_FEATURE = 'note-detail'

type NotesOwner = RouteSurfaceOwner & Omit<NotesEditorOwner, 'tabId'> & NoteIntentOwner & {
  generation?: number
  setEntity?: (type: string, value: Record<string, unknown> | null) => void
  resourceTicket?: (generation?: number) => unknown
}

export interface NotesIndexPresentInput {
  owner: NotesOwner
  host: HTMLElement
  generation?: number
  shell?: boolean
}

export interface NoteDetailPresentInput extends NotesIndexPresentInput {
  noteId: string
  read: NotePageRead | null
  readFailed?: boolean
  signal?: AbortSignal
}

export function presentNotesIndex({ owner, host, generation, shell }: NotesIndexPresentInput): boolean {
  const route: Omit<NotesIndexRouteInstance, 'generation'> & { generation?: number } = {
    name: 'notes', canonicalHash: '#/notes', params: {}, ownsMainShell: shell !== false, generation,
  }
  return presentRouteSurface({
    owner, host, route,
    render: (current) => createVNode(NotesIndexRoute, { intents: browserNoteIntents(owner, current), generation: current }),
  })
}

function attachEditor(input: NoteDetailPresentInput, read: NotePageRead, editor: ShallowRef<PaneEditor | null>): void {
  const { owner, signal } = input
  const generation = input.generation ?? Number(owner.generation)
  const isCurrent = () => owner.isCurrent?.(generation) === true
  if (!isCurrent()) return
  const ticket = owner.resourceTicket?.(generation) ?? null
  const record: Record<string, unknown> = { ...window.prksNoteAsWork?.(read.note) }
  // The server has no revision of a Note that it does not have.
  if (read.pendingCreate) record.research_note_revision = undefined
  owner.setEntity?.('note', record)
  classic('prksRememberWorkNotesCanonical')?.(owner, record, read.source)
  classic('prksBindWorkNotesSync')?.(owner)
  presentWorkResearchNotes(owner, record)
  startNotesEditor({
    ctx: owner, record, ticket, signal, isCurrent, pendingCreate: read.pendingCreate,
    onRepaint: () => { editor.value = null },
    onReady: () => {
      editor.value = (owner.getResource?.('workNotes') as { editor?: PaneEditor } | undefined)?.editor ?? null
    },
  })
}

export function presentNoteDetail(input: NoteDetailPresentInput): boolean {
  const { owner, host, noteId, read, generation } = input
  const route: Omit<NoteDetailRouteInstance, 'generation'> & { generation?: number } = {
    name: 'note-detail', canonicalHash: noteHref(noteId), params: { noteId }, ownsMainShell: input.shell !== false, generation,
  }
  const editor = shallowRef<PaneEditor | null>(null)
  const painted = presentRouteSurface({
    owner, host, route,
    render: (current) => createVNode(NoteRoute, {
      key: `${noteId}:${current}`,
      noteId, owner, editor,
      found: !!read,
      readFailed: input.readFailed === true,
      intents: browserNoteIntents(owner, current),
    }),
  })
  if (painted && read) attachEditor(input, read, editor)
  return painted
}

function isRequest(value: unknown, feature: string): value is NoteDetailPresentInput {
  const record = value as { feature?: unknown; owner?: unknown } | null
  return !!record && typeof record === 'object' && record.feature === feature && !!record.owner
}

export function registerNotesBridge(target: Window = window): void {
  registerRouteWindowBridge(target)
  target.prksReadNoteForPage = (noteId, signal) => readNoteForPage(noteId, signal)
  target.prksNoteRecords = noteRecords()
  target.prksCreateNoteFlow = () => {
    const { current, open } = recordOpener()
    return createNote(current, open)
  }
  registerEarlyRoutePresenter(NOTES_FEATURE, (request, host) =>
    isRequest(request, NOTES_FEATURE) && presentNotesIndex({ ...request, host }), target)
  registerEarlyRoutePresenter(NOTE_DETAIL_FEATURE, (request, host) =>
    isRequest(request, NOTE_DETAIL_FEATURE) && !!request.noteId && presentNoteDetail({ ...request, host }), target)
}
