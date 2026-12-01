import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import PrksEditStatus from './PrksEditStatus.vue'

describe('PrksEditStatus', () => {
  it('keeps an empty polite live region while there is nothing to say', () => {
    const wrapper = mount(PrksEditStatus, { props: { status: null } })
    const region = wrapper.get('.prks-edit-status')
    expect(region.attributes('aria-live')).toBe('polite')
    expect(region.find('p').exists()).toBe(false)
  })

  it('shows a conflict as warning text with a dot and the word Conflict', () => {
    const wrapper = mount(PrksEditStatus, {
      props: { status: { kind: 'conflict', message: 'This group changed in another tab.' } },
    })
    const message = wrapper.get('p')
    expect(message.classes()).toContain('prks-inline-message--warning')
    expect(message.attributes('data-prks-edit-status')).toBe('conflict')
    expect(wrapper.get('.prks-op-conflict').text()).toBe('Conflict')
    expect(wrapper.get('[data-prks-edit-status-message]').text()).toBe('This group changed in another tab.')
  })

  it('shows an error as danger text with the word Error', () => {
    const wrapper = mount(PrksEditStatus, { props: { status: { kind: 'error', message: 'Name is required.' } } })
    const message = wrapper.get('p')
    expect(message.classes()).toContain('prks-inline-message--error')
    expect(wrapper.find('.prks-op-conflict').exists()).toBe(false)
    expect(wrapper.get('.prks-status--danger').text()).toBe('Error')
    expect(wrapper.get('[data-prks-edit-status-message]').text()).toBe('Name is required.')
  })
})
