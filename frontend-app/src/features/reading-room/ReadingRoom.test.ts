import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chooseAnimations } from '../../motion'
import { pageTurn, stillPages } from './page-turn'
import ReadingRoom from './ReadingRoom.vue'

beforeEach(() => chooseAnimations('on'))
afterEach(() => chooseAnimations('system'))

describe('the turning page', () => {
  it('starts as the right page and ends as the left page, so the loop has no jump', () => {
    const outline = pageTurn.outline.split(';')
    expect(outline[0]).toBe(stillPages.right)
    expect(outline.at(-1)).toBe(stillPages.left)
    expect(pageTurn.front.split(';')[0]).toBe(stillPages.rightText)
    expect(pageTurn.back.split(';').at(-1)).toBe(stillPages.leftText)
  })

  it('has one time for each frame', () => {
    const times = pageTurn.keyTimes.split(';')
    for (const frames of [pageTurn.outline, pageTurn.front, pageTurn.back]) expect(frames.split(';')).toHaveLength(times.length)
    expect([...times].sort((a, b) => Number(a) - Number(b))).toEqual(times)
  })
})

describe('ReadingRoom', () => {
  it('is hidden from assistive technology', () => {
    const wrapper = mount(ReadingRoom)
    expect(wrapper.get('svg').attributes()).toMatchObject({ 'aria-hidden': 'true', focusable: 'false' })
    expect(wrapper.find('.room-turn animate').exists()).toBe(true)
  })

  it('stands still after Stop animations, which says so where the focus was', async () => {
    const wrapper = mount(ReadingRoom, { attachTo: document.body })
    await wrapper.get('button').trigger('click')
    await nextTick()
    expect(wrapper.find('animate').exists()).toBe(false)
    expect(wrapper.classes()).toContain('is-still')
    expect(wrapper.find('button').exists()).toBe(false)
    expect(document.activeElement?.textContent).toBe('Animations are stopped.')
    wrapper.unmount()
  })

  it('has no turning page and no button with reduced animations', () => {
    chooseAnimations('reduced')
    const wrapper = mount(ReadingRoom)
    expect(wrapper.find('.room-turn').exists()).toBe(false)
    expect(wrapper.get('.prks-reading-room__note').text()).toBe('')
  })
})
