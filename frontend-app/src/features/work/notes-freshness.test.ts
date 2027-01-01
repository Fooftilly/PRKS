import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { prksQueryClient } from '../../query/client'
import { prksQueryKeys } from '../../query/keys'
import { takeServerNote } from '../notes/records'
import { watchNotesFreshness, type NotesFreshness } from './notes-freshness'

const g = window as unknown as Record<string, unknown>
const named = [
  'prksForEachLiveTabContext', 'prksOfflineRuntimeState', 'prksOfflineRuntimeSubscribe', 'prksRequest', 'prksSync',
  'prksRefreshPendingWorkNotes', 'prksPendingWorkNoteRows', 'prksWorkNoteObserved', 'prksTakeNewerResearchNote', 'prksTakeNewerReminders',
]
const base = { value: 'Old', revision: 3 }
let state = { research_note_revision: 3, private_note_revision: 3 }
let queued: unknown[] = []
let reachable = 'online'
let onSync: (event: unknown) => void
let onReach: (state: string) => void
let watch: NotesFreshness
const request = vi.fn(async (_url: string) => ({ ok: true, json: async () => state }))
const research = vi.fn()
const reminders = vi.fn()
const ctx = { mounted: true, generation: 1, root: document.body, getEntity: () => ({ id: 'W 1' }), getResource: () => ctx.notes, notes: null as unknown }

beforeEach(() => {
  vi.useFakeTimers()
  state = { research_note_revision: 3, private_note_revision: 3 }
  queued = []
  reachable = 'online'
  Object.assign(ctx, { mounted: true, generation: 1, notes: null })
  Object.assign(g, {
    prksForEachLiveTabContext: (visit: (c: typeof ctx) => void) => visit(ctx),
    prksOfflineRuntimeState: () => reachable,
    prksOfflineRuntimeSubscribe: (fn: typeof onReach) => { onReach = fn; return () => {} },
    prksRequest: request,
    prksSync: { subscribe: (fn: typeof onSync) => { onSync = fn; return () => {} } },
    prksRefreshPendingWorkNotes: async () => {},
    prksPendingWorkNoteRows: () => queued,
    prksWorkNoteObserved: () => base,
    prksTakeNewerResearchNote: research,
    prksTakeNewerReminders: reminders,
  })
  document.body.innerHTML = '<div class="work-notes-pane"><textarea></textarea></div>'
  watch = watchNotesFreshness(window)
})
afterEach(() => {
  watch.stop()
  for (const name of named) delete g[name]
  vi.clearAllMocks()
  vi.useRealTimers()
})

const settle = () => vi.advanceTimersByTimeAsync(0)

it('takes only the note with a newer revision', async () => {
  state.private_note_revision = 4
  window.dispatchEvent(new Event('focus'))
  await settle()
  expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/works/W%201/notes-state'])
  expect(reminders).toHaveBeenCalledWith(ctx, 'W 1', base)
  expect(research).not.toHaveBeenCalled()
})

it('keeps a note with a queued save, and one that left its page during the check', async () => {
  state.research_note_revision = 4
  queued = [{}]
  await watch.check(ctx)
  queued = []
  const checking = watch.check(ctx)
  ctx.generation = 2
  await checking
  expect(research).not.toHaveBeenCalled()
  await watch.check(ctx)
  expect(research).toHaveBeenCalledOnce()
})

it('leaves a Note deleted when an older check answers after the deletion', async () => {
  const note = { id: 'N-1', title: 'Tides', title_revision: 1, text: 'x', text_revision: 4 }
  const entity = vi.spyOn(ctx, 'getEntity').mockImplementation(() => ({ id: 'N-1' }))
  g.prksIsNoteId = () => true
  let answer = () => {}
  request.mockImplementationOnce(() => new Promise((done) => { answer = () => done({ ok: true, json: async () => note as never }) }))
  const checking = watch.check(ctx)
  takeServerNote('N-1', null)
  answer()
  await checking
  expect(prksQueryClient().getQueryData(prksQueryKeys.notes.detail('N-1'))).toBeNull()
  delete g.prksIsNoteId
  entity.mockRestore()
})

it('checks after a save in another window of the same Work only', async () => {
  const event = (id: string) => ({ relayed: { op: { entity_id: id, operation: 'SET_WORK_RESEARCH_NOTE' } } })
  onSync(event('W 2'))
  onSync({ acknowledged: {}, op: { entity_id: 'W 1', operation: 'SET_WORK_RESEARCH_NOTE' } })
  await settle()
  expect(request).not.toHaveBeenCalled()
  onSync(event('W 1'))
  onSync(event('W 1'))
  await settle()
  // The second save can be newer than the answer of the first check.
  expect(request).toHaveBeenCalledTimes(2)
})

it('checks on return of the connection and slowly while the page is visible', async () => {
  reachable = 'offline'
  window.dispatchEvent(new Event('focus'))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(request).not.toHaveBeenCalled()
  reachable = 'online'
  onReach('online')
  await settle()
  expect(request).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(request).toHaveBeenCalledTimes(2)
  const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  await vi.advanceTimersByTimeAsync(60_000)
  expect(request).toHaveBeenCalledTimes(2)
  hidden.mockRestore()
})

it('checks when the note is used after a pause, not while text is typed', async () => {
  const field = document.querySelector('textarea')!
  const key = () => field.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }))
  key()
  key()
  await settle()
  expect(request).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(5_000)
  ctx.notes = { drafting: true }
  key()
  await settle()
  expect(request).toHaveBeenCalledTimes(1)
  ctx.notes = null
  key()
  await settle()
  expect(request).toHaveBeenCalledTimes(2)
})

it('waits a full interval before the first slow check of a Work that just opened', async () => {
  await vi.advanceTimersByTimeAsync(30_000)
  expect(request).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(request).toHaveBeenCalledTimes(1)
})
