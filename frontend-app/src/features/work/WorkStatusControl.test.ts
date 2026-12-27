import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { QueuedOperation, UndoWrite } from '../undo/families'
import { hideMessage, message, registerUndo, undoLast } from '../undo/undo'
import WorkStatusControl from './WorkStatusControl.vue'

const target = window as unknown as Record<string, unknown>
let writes: unknown[][]
let refuse: Error | null
let base: { value: string; revision: number } | null
let stop: () => void
let wrapper: VueWrapper

beforeEach(() => {
  writes = []
  refuse = null
  base = { value: 'In Progress', revision: 4 }
  target.prksReadWorkMetadataState = vi.fn(() => Promise.resolve(null))
  target.prksSync = {
    store: {
      asUndo: (write: () => unknown) => write(),
      saveWorkMetadataFields: async (...args: unknown[]) => {
        if (refuse) throw refuse
        writes.push(args)
        return []
      },
    },
    subscribe: () => () => undefined,
    changed: vi.fn(),
  }
  target.prksDurableOperationsOrNone = async () => []
  target.prksObservedWorkField = async () => base
  stop = registerUndo(window)
  wrapper = mount(WorkStatusControl, {
    props: { workId: 'W', status: 'In Progress' }, attachTo: document.body, global: { stubs: { transition: true } },
  })
})

afterEach(() => {
  wrapper.unmount()
  hideMessage()
  stop()
  for (const name of ['prksSync', 'prksReadWorkMetadataState', 'prksDurableOperationsOrNone', 'prksObservedWorkField']) Reflect.deleteProperty(target, name)
})

const store = () => (target.prksSync as { store: Record<string, unknown> }).store
const waitingChange = (id: string, value: string): QueuedOperation => ({
  op_id: id, operation: 'SET_WORK_METADATA_FIELD', entity_id: 'W', status: 'pending', base_revision: 4, payload: { field: 'status', value },
})
const opener = () => wrapper.get('.work-status-shortcut')
const choices = () => wrapper.findAll('.work-status-control__choice')
const openIt = async () => { await opener().trigger('click'); await flushPromises() }
const focusedName = () => document.activeElement?.getAttribute('aria-label')

it('names the status, and opens to five named choices with the present one marked and focused', async () => {
  expect(opener().attributes()).toMatchObject({ 'aria-label': 'Status: In Progress', 'aria-expanded': 'false' })
  await openIt()
  expect(opener().attributes('aria-expanded')).toBe('true')
  expect(choices().map((one) => one.attributes('aria-label'))).toEqual(['Not Started', 'Planned', 'In Progress', 'Completed', 'Paused'])
  expect(choices().map((one) => one.attributes('aria-pressed'))).toEqual(['false', 'false', 'true', 'false', 'false'])
  expect(focusedName()).toBe('In Progress')
})

it('saves a choice at once, closes and offers Undo', async () => {
  await openIt()
  await choices()[3].trigger('click')
  await flushPromises()
  expect(writes).toEqual([['W', { status: 'Completed' }, { status: { value: 'In Progress', revision: 4 } }]])
  expect(choices()).toHaveLength(0)
  expect(focusedName()).toBe('Status: Completed')
  expect(message).toMatchObject({ target: 'Completed', undoable: true })
  await undoLast()
  expect(writes[1]).toEqual(['W', { status: 'In Progress' }, { status: { value: 'Completed', revision: 4 } }])
  await wrapper.setProps({ status: 'Completed' })
  await wrapper.setProps({ status: 'In Progress' })
  expect(opener().attributes('aria-label')).toBe('Status: In Progress')
})

it('reads what a save is measured against when it appears, but not of a file the server does not have yet', async () => {
  await flushPromises()
  expect(target.prksReadWorkMetadataState).toHaveBeenCalledWith('W')
  target.prksDurableOperationsOrNone = async () => [{ operation: 'CREATE_WORK', entity_id: 'new' }]
  mount(WorkStatusControl, { props: { workId: 'new', status: 'Planned' } }).unmount()
  await flushPromises()
  expect(target.prksReadWorkMetadataState).toHaveBeenCalledTimes(1)
})

it.each([
  ['saves it without a message', 'In Progress', 1, ''],
  ['says that nothing was saved over a change of another device', 'Planned', 0, 'changed somewhere else'],
])('keeps a choice when the file is left before it is saved: %s', async (_name, value, saved, text) => {
  base = { value, revision: 4 }
  let answer: (() => void) | undefined
  target.prksObservedWorkField = () => new Promise((resolve) => { answer = () => resolve(base) })
  await wrapper.get('.work-status-shortcut').trigger('click')
  await wrapper.get('[aria-label="Paused"]').trigger('click')
  wrapper.unmount()
  answer?.()
  await flushPromises()
  expect(writes).toHaveLength(saved)
  if (text) expect(message.text).toContain(text)
  else expect(message.text).toBe('')
})

it('saves two quick choices in the order of the user', async () => {
  const answers: (() => void)[] = []
  let queued: unknown[] = []
  target.prksDurableOperationsOrNone = async () => queued
  target.prksObservedWorkField = () => new Promise((resolve) => answers.push(() => resolve(base)))
  store().saveWorkMetadataFields = async (...args: unknown[]) => {
    writes.push(args)
    queued = [waitingChange('one', 'Completed')]
  }
  await openIt()
  await choices()[3].trigger('click')
  await flushPromises()
  await openIt()
  await choices()[2].trigger('click')
  await flushPromises()
  expect(answers).toHaveLength(1)
  answers[0]()
  await flushPromises()
  answers[1]()
  await flushPromises()
  expect(writes.map((one) => one[1])).toEqual([{ status: 'Completed' }, { status: 'In Progress' }])
})

it.each(['while the saved status is read', 'before the write'])('saves the original status again when the waiting one is sent %s', async (when) => {
  let queued = [waitingChange('one', 'Completed')]
  const sent = () => {
    queued = []
    base = { value: 'Completed', revision: 5 }
  }
  await wrapper.setProps({ status: 'Completed' })
  target.prksDurableOperationsOrNone = async () => queued
  target.prksObservedWorkField = async () => {
    const read = base
    if (when !== 'before the write' && queued.length) sent()
    return read
  }
  store().asUndo = (write: () => unknown, { holds }: UndoWrite) => {
    if (when === 'before the write' && queued.length) sent()
    return holds(queued) ? write() : Promise.reject(Object.assign(new Error('superseded'), { prksLocalStoreCode: 'superseded' }))
  }
  await openIt()
  await choices()[2].trigger('click')
  await flushPromises()
  expect(writes).toEqual([['W', { status: 'In Progress' }, { status: { value: 'Completed', revision: 5 } }]])
  expect(opener().attributes('aria-label')).toBe('Status: In Progress')
})

it('saves nothing over a status that another device set and the page did not show', async () => {
  base = { value: 'Paused', revision: 5 }
  await openIt()
  await choices()[3].trigger('click')
  await flushPromises()
  expect(writes).toEqual([])
  expect(opener().attributes('aria-label')).toBe('Status: In Progress')
  expect(message).toMatchObject({ text: 'The status was changed somewhere else. Nothing was saved: choose again.', undoable: false })
})

it('keeps the base of a change that waits', async () => {
  base = { value: 'Paused', revision: 5 }
  target.prksDurableOperationsOrNone = async () => [{ op_id: 'one', operation: 'SET_WORK_METADATA_FIELD', entity_id: 'W',
    status: 'pending', base_revision: 4, payload: { field: 'status', value: 'In Progress' } }]
  await openIt()
  await choices()[3].trigger('click')
  await flushPromises()
  expect(writes).toEqual([['W', { status: 'Completed' }, { status: { value: 'Paused', revision: 4 } }]])
})

it('takes the hidden opener out of the tab order while the symbols show', async () => {
  await openIt()
  expect(opener().attributes('tabindex')).toBe('-1')
  await choices()[2].trigger('keydown', { key: 'Escape' })
  await flushPromises()
  expect(opener().attributes('tabindex')).toBeUndefined()
  expect(focusedName()).toBe('Status: In Progress')
})

it('moves with the arrows without saving, and shows the name of the symbol', async () => {
  await openIt()
  await choices()[2].trigger('keydown', { key: 'ArrowRight' })
  expect(focusedName()).toBe('Completed')
  await choices()[3].trigger('keydown', { key: 'ArrowRight' })
  await choices()[4].trigger('keydown', { key: 'ArrowRight' })
  expect(focusedName()).toBe('Not Started')
  await choices()[1].trigger('pointerenter', { pointerType: 'mouse' })
  expect(wrapper.get('.work-status-control__name').text()).toBe('Planned')
  expect(writes).toEqual([])
})

it.each([
  ['Escape', () => choices()[0].trigger('keydown', { key: 'Escape' })],
  ['a click outside', async () => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })) }],
  ['a click on the present status', () => choices()[2].trigger('click')],
])('closes without a change after %s', async (_name, act) => {
  await openIt()
  await act()
  await flushPromises()
  expect(choices()).toHaveLength(0)
  expect(writes).toEqual([])
  expect(opener().attributes('aria-label')).toBe('Status: In Progress')
})

it.each([
  ['the device refuses it', () => { refuse = new Error('full') }],
  ['the saved status is not known', () => { base = null }],
])('brings the old status back with a message when %s', async (_name, fail) => {
  fail()
  await openIt()
  await choices()[3].trigger('click')
  await flushPromises()
  expect(opener().attributes('aria-label')).toBe('Status: In Progress')
  expect(message).toMatchObject({ text: 'PRKS could not save the status. The old status stays.', undoable: false })
})
