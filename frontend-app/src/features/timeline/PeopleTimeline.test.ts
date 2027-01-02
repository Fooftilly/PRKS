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

async function open(people = ['P-1', 'P-2'], works?: string[]) {
  const wrapper = mount(PeopleTimeline, { props: { people, works }, attachTo: document.body })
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

  it('names the parts of two timelines in two panes apart', async () => {
    const panes = [await open(), await open()]
    const [one, other] = panes.map((pane) => pane.get('.timeline__missing').attributes('aria-labelledby')!)
    expect(one).not.toBe(other)
    for (const id of [one, other]) expect(document.querySelectorAll(`[id="${id}"]`)).toHaveLength(1)
    panes.forEach((pane) => { pane.unmount() })
  })

  it('opens a card with the first press of a finger, and the card opens the file', async () => {
    const wrapper = await open()
    const mark = wrapper.get('.timeline__mark')
    const press = new Event('pointerdown', { bubbles: true })
    Object.assign(press, { pointerType: 'touch' })
    mark.element.dispatchEvent(press)
    await flushPromises()
    // The handler of the workspace follows a link in the capture phase, before the component.
    const followed = vi.fn()
    const workspace = (event: Event): void => { if ((event.target as Element).closest('a[href]')) followed() }
    document.addEventListener('click', workspace, true)
    mark.element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    document.removeEventListener('click', workspace, true)
    await flushPromises()
    expect(followed).not.toHaveBeenCalled()
    expect(wrapper.get('a[data-timeline-tip]').attributes('href')).toBe('#/works/W-1')
    expect(wrapper.get('[data-timeline-tip]').text()).toContain('Thomas Nagel, about 37 years old')
    wrapper.unmount()
  })

  it('closes the card when the rows get another order or other people', async () => {
    const wrapper = await open()
    const card = async () => {
      const press = Object.assign(new Event('pointerdown', { bubbles: true }), { pointerType: 'touch' })
      wrapper.get('.timeline__mark').element.dispatchEvent(press)
      await wrapper.get('.timeline__mark').trigger('click')
      expect(wrapper.find('[data-timeline-tip]').exists()).toBe(true)
    }
    await card()
    await wrapper.get('.timeline__sort').setValue('name')
    expect(wrapper.find('[data-timeline-tip]').exists()).toBe(false)
    await card()
    await wrapper.setProps({ people: ['P-1'] })
    expect(wrapper.find('[data-timeline-tip]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('draws an uncertain death when nothing else tells it', async () => {
    const [nagel, nemo] = records.people
    window.prksPeopleAndWorks = async () => ({ works: [], people: [
      { ...nagel, birth_date: '1800', death_date: '1844?' }, { ...nemo, birth_date: '', death_date: '1844?' }] })
    const wrapper = await open()
    const drawn = (id: string, part: string) => wrapper.find(`[data-timeline-row="${id}"] ${part}`).exists()
    expect([drawn('P-1', '.timeline__life--to'), drawn('P-1', '.timeline__death'), drawn('P-2', '.timeline__death--around')]).toEqual([true, false, true])
    wrapper.unmount()
  })

  it('follows a change of a person or a file in another pane', async () => {
    vi.useFakeTimers()
    let tell: (event?: unknown) => void = () => {}
    const stop = vi.fn()
    vi.stubGlobal('prksSync', { subscribe: (listener: typeof tell) => { tell = listener; return stop } })
    const read = vi.fn(async () => records)
    window.prksPeopleAndWorks = read
    const wrapper = await open()
    read.mockResolvedValue({ ...records, works: [{ ...records.works[0]!, title: 'What Is It Like to Be a Bat?' }] })
    tell({ acknowledged: true, op: { entity_type: 'folder' } })
    await vi.runAllTimersAsync()
    expect(read).toHaveBeenCalledTimes(1)
    tell()
    tell({ acknowledged: true, op: { entity_type: 'work' } })
    await vi.runAllTimersAsync()
    expect(read).toHaveBeenCalledTimes(2)
    await wrapper.get('[data-timeline-table]').trigger('click')
    expect(wrapper.get('tbody').text()).toContain('What Is It Like to Be a Bat?')
    wrapper.unmount()
    expect(stop).toHaveBeenCalled()
    vi.useRealTimers()
  })

  it('says when it cannot read the people, and reads again', async () => {
    const report = vi.fn()
    vi.stubGlobal('prksReportClientError', report)
    window.prksPeopleAndWorks = async () => { throw new Error('down') }
    const wrapper = await open()
    expect(report.mock.calls).toEqual([[{ kind: 'api_client_error', source: 'timeline.fetch' }]])
    expect(wrapper.text()).toContain('PRKS could not load the timeline.')
    window.prksPeopleAndWorks = async () => records
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.find('.timeline__mark').exists()).toBe(true)
    wrapper.unmount()
  })

  it('keeps the answer of the first read when a later one fails', async () => {
    const answers: ((value: typeof records | null) => void)[] = []
    window.prksPeopleAndWorks = () => new Promise((resolve) => { answers.push(resolve) })
    const wrapper = await open(['P-1'])
    await wrapper.setProps({ people: ['P-2'] })
    await wrapper.setProps({ people: ['P-1'] })
    expect(answers).toHaveLength(3)
    answers[2]!(null)
    await flushPromises()
    answers[1]!(records)
    await flushPromises()
    answers[0]!({ people: [], works: [] })
    await flushPromises()
    expect([wrapper.find('.timeline__mark').exists(), wrapper.find('[data-timeline-retry]').exists()]).toEqual([true, false])
    wrapper.unmount()
  })

  it('reads again when it gets a person that it does not know', async () => {
    const read = vi.fn(async () => records)
    window.prksPeopleAndWorks = read
    const wrapper = await open(['P-1'])
    await wrapper.setProps({ people: ['P-2'] })
    expect(read).toHaveBeenCalledTimes(1)
    await wrapper.setProps({ people: ['P-9'] })
    expect(read).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('says that the timeline can be out of date when it cannot read again', async () => {
    let tell = (_event?: unknown) => {}
    window.prksPeopleAndWorks = async () => records
    vi.stubGlobal('prksSync', { subscribe: (listener: typeof tell) => { tell = listener; return () => {} } })
    vi.useFakeTimers()
    try {
      const wrapper = await open()
      expect(wrapper.find('[data-timeline-retry]').exists()).toBe(false)
      window.prksPeopleAndWorks = async () => null
      tell({ op: { entity_type: 'work' } })
      await vi.runAllTimersAsync()
      expect(wrapper.text()).toContain('The timeline can be out of date.')
      expect(wrapper.find('.timeline__mark').exists()).toBe(true)
      window.prksPeopleAndWorks = async () => records
      await wrapper.get('[data-timeline-retry]').trigger('click')
      await flushPromises()
      expect(wrapper.text()).not.toContain('out of date')
      wrapper.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the warning when an older read answers after the newest one failed', async () => {
    let tell = (_event?: unknown) => {}
    window.prksPeopleAndWorks = async () => records
    vi.stubGlobal('prksSync', { subscribe: (listener: typeof tell) => { tell = listener; return () => {} } })
    vi.useFakeTimers()
    try {
      const wrapper = await open()
      let answer = (_: typeof records) => {}
      window.prksPeopleAndWorks = () => new Promise((resolve) => { answer = resolve })
      tell({ op: { entity_type: 'work' } })
      await vi.runAllTimersAsync()
      window.prksPeopleAndWorks = async () => null
      tell({ op: { entity_type: 'work' } })
      await vi.runAllTimersAsync()
      answer(records)
      await flushPromises()
      expect(wrapper.text()).toContain('The timeline can be out of date.')
      window.prksPeopleAndWorks = async () => records
      await wrapper.get('[data-timeline-retry]').trigger('click')
      await flushPromises()
      expect(wrapper.find('[data-timeline-retry]').exists()).toBe(false)
      wrapper.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('says how many people and files the lists of this device do not have', async () => {
    window.prksPeopleAndWorks = async () => records
    const wrapper = await open(['P-9'], ['W-9'])
    expect(wrapper.get('[data-timeline-absent]').text()).toContain('2 people or files are not in the lists on this device yet')
    expect(wrapper.text()).not.toContain('No person or file here has a date.')
    const [person] = records.people
    window.prksPeopleAndWorks = async () => ({ people: [{ ...person, id: 'P-9' }], works: [{ id: 'W-9', title: 'Late', year: '1990' }] })
    await wrapper.get('[data-timeline-retry]').trigger('click')
    await flushPromises()
    expect([wrapper.find('[data-timeline-absent]').exists(), wrapper.findAll('.timeline__mark').length]).toEqual([false, 1])
    wrapper.unmount()
  })

  it('counts a person whom only a linked file brings in and whom the lists do not have', async () => {
    window.prksPeopleAndWorks = async () => ({
      people: [], works: [{ id: 'W-1', title: 'Undated', linked_people: [{ person_id: 'P-9', role_type: 'Author', last_name: 'Late' }, { person_id: 'P-8', role_type: 'Mentioned' }] }],
    })
    const wrapper = await open([], ['W-1'])
    expect(wrapper.get('[data-timeline-absent]').text()).toContain('1 person or file is not in the lists on this device yet')
    expect(wrapper.text()).not.toContain('No person or file here has a date.')
  })

  it('says what is missing when nobody has a date', async () => {
    const wrapper = await open(['P-2'])
    expect(wrapper.text()).toContain('No person or file here has a date.')
    expect(wrapper.find('.timeline__scroll').exists()).toBe(false)
    wrapper.unmount()
  })
})
