import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import PrksWorkList from './PrksWorkList.vue'
import { onWorkList, workListsIn, type WorkList } from './work-lists'

const works = Array.from({ length: 150 }, (_, index) => ({ id: `W-${index + 1}`, title: `Study ${index + 1}` }))
type Work = (typeof works)[number]

let comes: () => void = () => {}
class Observer {
  constructor(callback: IntersectionObserverCallback) {
    comes = () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function list(props: { matching?: ReadonlySet<Work> | null, scope?: string } = {}) {
  vi.stubGlobal('IntersectionObserver', Observer)
  return mount(PrksWorkList<Work>, {
    attachTo: document.body,
    props: { rows: works, rowKey: (row: Work) => row.id, ...props },
    slots: { default: `<template #default="{ row }"><a class="project-card--work-card" href="#">{{ row.title }}</a></template>` },
  })
}

describe('a long file list', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.replaceChildren()
  })

  it('draws the next files when the end comes near, and says how many are drawn', async () => {
    const wrapper = list()
    const status = wrapper.get('[role="status"]')
    expect(wrapper.findAll('a')).toHaveLength(60)
    expect(status.text()).toBe('60 of 150 files')
    comes()
    await nextTick()
    expect(wrapper.findAll('a')).toHaveLength(120)
    expect(status.text()).toBe('120 of 150 files')
    await wrapper.get('button').trigger('click')
    expect(wrapper.findAll('a')).toHaveLength(150)
    expect(wrapper.get('.prks-work-list-end').attributes('hidden')).toBeDefined()
    wrapper.unmount()
  })

  it('filters all files, and starts at the first ones again for a new text', async () => {
    const wrapper = list()
    comes()
    await wrapper.setProps({ matching: new Set(works.slice(140)), scope: 'x' })
    expect(wrapper.findAll('a').map((card) => card.text()).at(0)).toBe('Study 141')
    expect(wrapper.findAll('a')).toHaveLength(10)
    await wrapper.setProps({ matching: null, scope: '' })
    expect(wrapper.findAll('a')).toHaveLength(60)
    wrapper.unmount()
  })

  it('tells the page of every file, drawn or not', async () => {
    const wrapper = list({ matching: new Set(works.slice(100)) })
    const [found] = workListsIn(document.body)
    expect(found?.works().filter((work) => work.shown)).toHaveLength(50)
    expect(found?.works()[149]).toMatchObject({ id: 'W-150', title: 'Study 150', shown: true })
    await wrapper.setProps({ matching: null })
    found?.draw(100)
    await nextTick()
    expect(found?.drawn()).toBe(100)
    found?.drawFile('W-7')
    found?.drawFile('W-none')
    await nextTick()
    expect(found?.drawn()).toBe(100)
    found?.drawFile('W-130')
    await nextTick()
    expect(found?.drawn()).toBe(130)
    wrapper.unmount()
    expect(workListsIn(document.body)).toEqual([])
  })

  it('names the lists of a page in their order on it, also when an earlier one mounts later', () => {
    const later = list()
    const earlier = list()
    document.body.prepend(earlier.element)
    expect(workListsIn(document.body).map((found) => earlier.element.contains(found.el))).toEqual([true, false])
    earlier.unmount()
    later.unmount()
  })

  it('tells the page once when a list that it waits for is there', async () => {
    const come = vi.fn((found: WorkList) => found.draw(100))
    onWorkList(document.body, come)
    const wrapper = list()
    await nextTick()
    expect(wrapper.findAll('a')).toHaveLength(100)
    const second = list()
    expect(come).toHaveBeenCalledTimes(1)
    second.unmount()
    wrapper.unmount()
  })
})
