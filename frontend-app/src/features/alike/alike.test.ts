import { enableAutoUnmount, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import type { AlikeProbe, AlikeWork } from '../../api/works-alike'
import AddedAnyway from './AddedAnyway.vue'
import AlikeNotice from './AlikeNotice.vue'
import { alikeMerged, alikeOfAdded, forgetAlike, rememberAlike } from './added'
import { useAlikeCheck } from './check'

enableAutoUnmount(afterEach)

const work = (more: Partial<AlikeWork> = {}): AlikeWork => ({
  id: 'W/1', title: 'Facing Up', author: 'David Chalmers', year: '1995', folder: null, match: 'same', ...more,
})
const PROBE = { title: 'Facing Up', author: 'Chalmers', year: '' }

describe('the check while a form is filled in', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  function check(ask: (probe: AlikeProbe, signal?: AbortSignal) => Promise<AlikeWork[]>) {
    return effectScope().run(() => useAlikeCheck(ask))!
  }

  it('asks once after a pause, without the empty fields', async () => {
    const ask = vi.fn(async () => [work()])
    const alike = check(ask)
    alike.look({ title: 'Facing', author: 'Chalmers' })
    vi.advanceTimersByTime(400)
    alike.look(PROBE)
    alike.look(PROBE)
    await vi.advanceTimersByTimeAsync(600)
    expect(ask.mock.calls.map(([probe]: unknown[]) => probe)).toEqual([{ title: 'Facing Up', author: 'Chalmers' }])
    expect(alike.works.value).toHaveLength(1)
  })

  it('asks nothing for a title alone, and forgets the last answer', async () => {
    const ask = vi.fn(async () => [work()])
    const alike = check(ask)
    alike.look(PROBE)
    await vi.advanceTimersByTimeAsync(600)
    alike.look({ title: 'Facing Up' })
    await vi.advanceTimersByTimeAsync(600)
    expect(ask).toHaveBeenCalledTimes(1)
    expect(alike.works.value).toEqual([])
  })

  it('drops the matches of other values at once, but not those of the same PDF', async () => {
    const alike = check(async () => [work({ id: 'W/2', match: 'file' }), work()])
    alike.look({ ...PROBE, processing_item_id: 'I' })
    await vi.advanceTimersByTimeAsync(600)
    alike.look({ ...PROBE, title: 'Another one', processing_item_id: 'I' })
    expect(alike.works.value.map(({ id }) => id)).toEqual(['W/2'])
    alike.look({ ...PROBE, title: 'Another one' })
    expect(alike.works.value).toEqual([])
  })

  it('says nothing when it cannot ask', async () => {
    const ask = vi.fn(async (): Promise<AlikeWork[]> => [work()])
    const alike = check(ask)
    alike.look(PROBE)
    await vi.advanceTimersByTimeAsync(600)
    ask.mockRejectedValueOnce(new TypeError('offline'))
    alike.look({ ...PROBE, year: '1995' })
    await vi.advanceTimersByTimeAsync(600)
    expect(alike.works.value).toEqual([])
  })

  it('asks nothing offline, and checks the form when the connection returns', async () => {
    let state = 'server-unreachable'
    let changed = () => {}
    vi.stubGlobal('prksOfflineRuntimeState', () => state)
    vi.stubGlobal('prksOfflineRuntimeSubscribe', (listener: () => void) => {
      changed = listener
      return () => {}
    })
    const ask = vi.fn(async () => [work()])
    const alike = check(ask)
    alike.look(PROBE)
    await vi.advanceTimersByTimeAsync(600)
    expect(ask).not.toHaveBeenCalled()
    state = 'online'
    changed()
    await vi.advanceTimersByTimeAsync(600)
    expect(ask).toHaveBeenCalledTimes(1)
    expect(alike.works.value).toHaveLength(1)

    ask.mockRejectedValueOnce(new TypeError('no connection'))
    alike.look({ ...PROBE, year: '1995' })
    await vi.advanceTimersByTimeAsync(600)
    state = 'server-unreachable'
    changed()
    state = 'online'
    changed()
    await vi.advanceTimersByTimeAsync(600)
    expect(ask).toHaveBeenCalledTimes(3)
    expect(alike.works.value).toHaveLength(1)
    vi.unstubAllGlobals()
  })

  it('ignores an answer to values that are gone', async () => {
    const answers: ((works: AlikeWork[]) => void)[] = []
    const alike = check(() => new Promise((resolve) => { answers.push(resolve) }))
    alike.look(PROBE)
    await vi.advanceTimersByTimeAsync(600)
    alike.drop()
    answers[0]!([work()])
    await vi.advanceTimersByTimeAsync(0)
    expect(alike.works.value).toEqual([])
  })
})

describe('the notice', () => {
  it('names each file and opens it without leaving the form', () => {
    const view = mount(AlikeNotice, { props: { works: [
      work({ match: 'file', folder: { id: 'F-1', title: 'The hard problem' } }), work({ id: 'W-2', match: 'similar', author: '', year: '' }),
    ] } })
    expect(view.findAll('[data-alike-match]').map(row => row.text().replace(/\s+/g, ' '))).toEqual([
      'This file is already in your library: Facing Up · David Chalmers · 1995 · in The hard problem Open it',
      'Similar to a file you have: Facing Up Open it',
    ])
    const link = view.get('a')
    expect([link.attributes('href'), link.attributes('target')]).toEqual(['#/works/W%2F1', '_blank'])
    expect(link.attributes('aria-label')).toBe('Open Facing Up in a new browser tab')
  })

  it('keeps its status region while there is nothing to say', async () => {
    const view = mount(AlikeNotice, { props: { works: [] as AlikeWork[] } })
    const region = view.get('[role="status"]').element
    expect(region.textContent).toBe('')
    await view.setProps({ works: [work()] })
    expect(view.get('[role="status"]').element).toBe(region)
  })
})

describe('the offer on the page of the new file', () => {
  afterEach(() => { forgetAlike('W-NEW'); vi.unstubAllGlobals() })

  it('merges the new file into the one that was there, and goes when dismissed', async () => {
    const open = vi.fn()
    vi.stubGlobal('prksOpenWorkMerge', open)
    rememberAlike('W-NEW', [work({ match: 'similar' })])
    const view = mount(AddedAnyway, { props: { workId: 'W-NEW', title: 'New' } })
    expect(view.text()).toContain('This file is similar to Facing Up · David Chalmers · 1995')
    await view.get('[data-alike-merge]').trigger('click')
    expect(open).toHaveBeenCalledWith({ id: 'W-NEW', title: 'New' }, expect.objectContaining({ target: { id: 'W/1', title: 'Facing Up' } }))
    await view.get('[data-alike-dismiss]').trigger('click')
    expect(view.find('[data-prks-added-anyway]').exists()).toBe(false)
  })

  it('never offers a merge of the new file with itself', () => {
    rememberAlike('W-NEW', [work({ id: 'W-NEW', match: 'file' })])
    expect(alikeOfAdded('W-NEW')).toEqual([])
    rememberAlike('W-NEW', [work({ id: 'W-NEW', match: 'file' }), work()])
    expect(alikeOfAdded('W-NEW').map(({ id }) => id)).toEqual(['W/1'])
  })

  it('goes when the other file is merged away', async () => {
    rememberAlike('W-NEW', [work(), work({ id: 'W-2', title: 'Second' })])
    const view = mount(AddedAnyway, { props: { workId: 'W-NEW', title: 'New' } })
    alikeMerged('W/1')
    await view.vm.$nextTick()
    expect(view.findAll('[data-alike-merge]').map(button => button.attributes('data-alike-merge'))).toEqual(['W-2'])
    alikeMerged('W-2')
    await view.vm.$nextTick()
    expect(view.find('[data-prks-added-anyway]').exists()).toBe(false)
  })

  it('is not there for another file', () => {
    rememberAlike('W-NEW', [work()])
    expect(mount(AddedAnyway, { props: { workId: 'W-OLD', title: '' } }).html()).toBe('<!--v-if-->')
  })
})
