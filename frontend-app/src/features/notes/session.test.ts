import '../../../../frontend/js/note-state.js'
import '../../../../frontend/js/research-links.js'
import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { prksQueryClient } from '../../query/client'
import { dismissRouteSurface } from '../../route-surface/lifecycle'
import type { NotePageRead, NoteRecord } from './records'
import { presentNoteDetail, presentNotesIndex } from './session'

const ID = 'N-' + '1'.repeat(32)
const record: NoteRecord = {
  id: ID, title: 'Tides', text: 'The moon', created_at: '2026-12-28 10:00:00', updated_at: '2026-12-28 10:00:00',
  title_revision: 1, text_revision: 1,
}
const read: NotePageRead = { note: record, name: 'Tides', source: 'server', pendingCreate: false }
const w = window as unknown as Record<string, unknown>
const names = ['prksSync', 'prksOfflineReadList', 'prksOfflineReadEntity', 'prksCreateNoteDurably', 'prksDeleteNoteDurably', 'prksNavigate', 'prksConfirmDestructive']
let host: HTMLElement
let current = true
const navigate = vi.fn()
let owner: { tabId: string; isCurrent(): boolean }
let generation = 0

beforeEach(() => {
  current = true
  owner = { tabId: 'tab', isCurrent: () => current }
  generation = 0
  host = document.body.appendChild(document.createElement('div'))
  navigate.mockReset()
  Object.assign(w, {
    prksSync: { store: { listOperations: async () => [] }, subscribe: () => () => {} },
    prksOfflineReadList: async () => ({ source: 'server', value: [{ ...record, excerpt: 'The moon' }] }),
    prksOfflineReadEntity: async (kind: string) => (kind === 'note' ? { source: 'server', value: record } : { source: 'unavailable' }),
    prksNavigate: navigate,
  })
})
afterEach(() => {
  dismissRouteSurface(owner)
  prksQueryClient().clear()
  document.body.innerHTML = ''
  for (const name of names) delete w[name]
})

const press = (role: string) => host.querySelector<HTMLElement>(`[data-prks-role="${role}"]`)!.click()
async function detail(found: NotePageRead | null, readFailed = false) {
  presentNoteDetail({ owner, host, noteId: ID, read: found, readFailed, generation: (generation += 1) })
  await flushPromises()
}

it('makes a Note and opens it with the focus in its title', async () => {
  w.prksCreateNoteDurably = vi.fn(async () => ({ entity_id: ID }))
  presentNotesIndex({ owner, host, generation: (generation += 1) })
  await flushPromises()
  expect(host.querySelector('[data-prks-role="note-row"]')?.textContent).toContain('Tides')
  press('note-new')
  await flushPromises()
  expect(navigate).toHaveBeenCalledWith(`#/notes/${ID}`, { tabId: 'tab' })
  dismissRouteSurface(owner)
  await detail(read)
  expect((document.activeElement as HTMLElement).dataset.prksRole).toBe('note-title')
})

it('opens nothing when the user went on before the Note was made', async () => {
  w.prksCreateNoteDurably = async () => { current = false; return { entity_id: ID } }
  presentNotesIndex({ owner, host, generation: (generation += 1) })
  await flushPromises()
  press('note-new')
  await flushPromises()
  expect(navigate).not.toHaveBeenCalled()
})

it('deletes only after a yes, then goes to the list', async () => {
  const confirm = vi.fn(async () => false)
  const remove = vi.fn(async () => null)
  Object.assign(w, { prksConfirmDestructive: confirm, prksDeleteNoteDurably: remove })
  await detail(read)
  press('note-delete')
  await flushPromises()
  expect(remove).not.toHaveBeenCalled()
  confirm.mockResolvedValue(true)
  press('note-delete')
  await flushPromises()
  expect(remove).toHaveBeenCalledWith(ID, 'Tides')
  expect(navigate).toHaveBeenCalledWith('#/notes', { tabId: 'tab', replace: true })
})

it.each([
  [false, 'Note not found'],
  [true, 'The Note could not be loaded'],
])('says why there is no Note to show (read failed: %s)', async (failed, text) => {
  await detail(null, failed)
  expect(host.textContent).toContain(text)
  expect(host.querySelector('[data-prks-role="note-title"]')).toBeNull()
})
