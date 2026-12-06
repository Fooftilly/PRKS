import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { t } from '../i18n'
import PrksEditStatus from './PrksEditStatus.vue'

describe('PrksEditStatus', () => {
  it('keeps an empty polite live region while there is nothing to say', () => {
    const wrapper = mount(PrksEditStatus, { props: { status: null } })
    const region = wrapper.get('.prks-edit-status')
    expect(region.attributes('aria-live')).toBe('polite')
    expect(region.find('p').exists()).toBe(false)
  })

  it('leads a calm conflict message with the warning dot and the word Conflict', () => {
    const wrapper = mount(PrksEditStatus, {
      props: { status: { kind: 'conflict', message: 'This group changed in another tab.' } },
    })
    const message = wrapper.get('p')
    expect(message.classes()).toEqual(['prks-inline-message'])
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

  it('repaints a local message when the language changes and keeps a server message as sent', async () => {
    window.prksI18n!.setPreference('en-XA')
    try {
      const local = mount(PrksEditStatus, {
        props: { status: { kind: 'error', message: () => t('playlists.detail.titleRequired') } },
      })
      const server = mount(PrksEditStatus, { props: { status: { kind: 'error', message: 'Name is taken.' } } })
      expect(local.get('[data-prks-edit-status-message]').text()).toContain('⟦')
      window.prksI18n!.setPreference('en')
      await flushPromises()
      expect(local.get('[data-prks-edit-status-message]').text()).toBe('Title is required.')
      expect(server.get('[data-prks-edit-status-message]').text()).toBe('Name is taken.')
    } finally {
      window.prksI18n!.setPreference('en')
    }
  })
})
