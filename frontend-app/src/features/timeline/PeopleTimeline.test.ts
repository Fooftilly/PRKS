import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import PeopleTimeline from './PeopleTimeline.vue'

const records = {
  people: [
    { id: 'P-1', first_name: 'Thomas', last_name: 'Nagel', birth_date: '1937', death_date: '' },
    { id: 'P-2', first_name: 'Nemo', last_name: '', birth_date: 'spring 1900', death_date: '' },
  ],
  works: [
    { id: 'W-1', title: 'Bat', year: '1974', status: 'Completed', doc_type: 'article', linked_people: [{ person_id: 'P-1', role_type: 'Author' }] },
    { id: 'W-2', title: 'Undated', year: '', status: 'Planned', linked_people: [{ person_id: 'P-1', role_type: 'Editor' }] },
  ],
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  window.prksPeopleAndWorks = async () => records
})
afterEach(() => {
  vi.unstubAllGlobals()
  delete window.prksPeopleAndWorks
})

async function open(people = ['P-1', 'P-2']) {
  const wrapper = mount(PeopleTimeline, { props: { people }, attachTo: document.body })
  await flushPromises()
  return wrapper
}

describe('PeopleTimeline', () => {
  it('draws who has a date and names what it cannot place', async () => {
    const wrapper = await open()
    expect(wrapper.findAll('[data-timeline-row]').map((row) => row.attributes('data-timeline-row'))).toEqual(['P-1'])
    expect(wrapper.get('.timeline__mark').attributes('href')).toBe('#/works/W-1')
    const missing = wrapper.get('.timeline__missing').text()
    expect(missing).toContain('born: spring 1900')
    expect(missing).toContain('Undated')
    wrapper.unmount()
  })

  it('keeps the drawing out of the tab order and has a table instead', async () => {
    const wrapper = await open()
    const drawing = wrapper.get('.timeline__scroll')
    expect(drawing.attributes('aria-hidden')).toBe('true')
    expect(drawing.findAll('a').every((link) => link.attributes('tabindex') === '-1')).toBe(true)
    const button = wrapper.get('[data-timeline-table]')
    expect(button.attributes('aria-expanded')).toBe('false')
    await button.trigger('click')
    expect(button.attributes('aria-expanded')).toBe('true')
    const row = wrapper.get('tbody tr').text()
    for (const fact of ['Thomas Nagel', '1937', 'Bat', '1974', 'Completed', 'entry without a file', 'about 37 years old']) expect(row).toContain(fact)
    wrapper.unmount()
  })

  it('opens a card with the first press of a finger, and the card opens the file', async () => {
    const wrapper = await open()
    const mark = wrapper.get('.timeline__mark')
    const press = new Event('pointerdown', { bubbles: true })
    Object.assign(press, { pointerType: 'touch' })
    mark.element.dispatchEvent(press)
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    mark.element.dispatchEvent(click)
    await flushPromises()
    expect(click.defaultPrevented).toBe(true)
    expect(wrapper.get('a[data-timeline-tip]').attributes('href')).toBe('#/works/W-1')
    expect(wrapper.get('[data-timeline-tip]').text()).toContain('Thomas Nagel, about 37 years old')
    wrapper.unmount()
  })

  it('says when it cannot read the people, and reads again', async () => {
    window.prksPeopleAndWorks = async () => null
    const wrapper = await open()
    expect(wrapper.text()).toContain('PRKS could not load the timeline.')
    window.prksPeopleAndWorks = async () => records
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.find('.timeline__mark').exists()).toBe(true)
    wrapper.unmount()
  })

  it('says what is missing when nobody has a date', async () => {
    const wrapper = await open(['P-2'])
    expect(wrapper.text()).toContain('No person or file here has a date.')
    expect(wrapper.find('.timeline__scroll').exists()).toBe(false)
    wrapper.unmount()
  })
})
