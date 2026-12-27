import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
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

it('reads what a save is measured against when it appears', () => {
  expect(target.prksReadWorkMetadataState).toHaveBeenCalledWith('W')
})

it('saves nothing once the file left the page', async () => {
  let answer: (() => void) | undefined
  target.prksObservedWorkField = () => new Promise((resolve) => { answer = () => resolve(base) })
  await wrapper.get('.work-status-shortcut').trigger('click')
  await wrapper.get('[aria-label="Paused"]').trigger('click')
  wrapper.unmount()
  answer?.()
  await flushPromises()
  expect(writes).toEqual([])
  expect(message.text).toBe('')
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
