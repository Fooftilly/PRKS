import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WorkArgumentsSection from './WorkArgumentsSection.vue'

const alienation = {
  id: 'A1', name: 'Alienation', kind: 'stance',
  targets: [{ type: 'position', id: 'P1', name: 'Materialism', verdict_id: 'supports', verdict_label: '' }],
  sources: [{ work_id: 'W2', pages: '1' }, { work_id: 'W1', pages: '7' }],
}
/** null: IndexedDB cannot be read. */
let queue: object[] | null = []
let emit: (event?: unknown) => void = () => {}
const stop = vi.fn()
const read = vi.fn<(workId: string) => Promise<unknown[] | null>>()

function open(workId = 'W1') {
  window.prksArgumentsCitingWork = read
  window.prksSync = {
    subscribe: (listener) => { emit = listener; return stop },
    store: { listOperations: async () => { if (!queue) throw new Error('IndexedDB is unavailable.'); return queue } },
  }
  return mount(WorkArgumentsSection, { props: { workId } })
}

afterEach(() => {
  queue = []
  read.mockReset()
  stop.mockReset()
  delete window.prksArgumentsCitingWork
  delete window.prksSync
})

describe('the Arguments of a Work', () => {
  it('links each one with its kind, what it responds to and the cited pages of this Work', async () => {
    read.mockResolvedValue([alienation])
    const section = open()
    await flushPromises()
    const row = section.get('a')
    expect(row.attributes('href')).toBe('#/arguments/A1')
    expect(row.findAll('span span span').map((part) => part.text())).toEqual(['Alienation', 'Stance', 'Supports · Materialism', 'pp. 7'])
  })

  it('shows the acknowledged rows when the queue of this device cannot be read', async () => {
    read.mockResolvedValue([alienation])
    queue = null
    const section = open()
    await flushPromises()
    expect(section.findAll('a')).toHaveLength(1)
  })

  it('tells an empty list from one that this device does not have', async () => {
    read.mockResolvedValueOnce([]).mockResolvedValueOnce(null)
    const section = open()
    expect(section.find('p').exists()).toBe(false)
    await flushPromises()
    expect(section.get('p').text()).toBe('No Argument or Stance has this Work as a source.')
    await section.setProps({ workId: 'W2' })
    await flushPromises()
    expect(read).toHaveBeenLastCalledWith('W2')
    expect(section.get('p').text()).toBe('This list has not been cached on this device.')
  })

  it('reads again when a change of an Argument is queued or acknowledged, and not for other changes', async () => {
    read.mockResolvedValue([])
    const section = open()
    await flushPromises()
    queue = [{ op_id: 'o1', operation: 'SET_WORK_NOTES', status: 'pending' }]
    emit({})
    await flushPromises()
    expect(read).toHaveBeenCalledTimes(1)
    read.mockResolvedValue([alienation])
    queue = [{ op_id: 'o2', operation: 'SET_ARGUMENT_SOURCES', status: 'pending' }]
    emit({})
    await flushPromises()
    expect(section.findAll('a')).toHaveLength(1)
    queue = [{ op_id: 'o2', operation: 'SET_ARGUMENT_SOURCES', status: 'pending', payload: { sources: [] } }]
    emit({})
    await flushPromises()
    expect(read).toHaveBeenCalledTimes(3)
    emit({ relayed: { acknowledged: {}, operation: 'DELETE_ARGUMENT' } })
    await flushPromises()
    expect(read).toHaveBeenCalledTimes(4)
    section.unmount()
    expect(stop).toHaveBeenCalledOnce()
  })

  it('keeps the answer for the Work it shows now', async () => {
    let late: (rows: unknown[]) => void = () => {}
    read.mockImplementationOnce(() => new Promise((resolve) => { late = resolve })).mockResolvedValue([])
    const section = open()
    await flushPromises()
    await section.setProps({ workId: 'W2' })
    await flushPromises()
    late([alienation])
    await flushPromises()
    expect(section.find('a').exists()).toBe(false)
  })
})
