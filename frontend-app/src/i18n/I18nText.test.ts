import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { h } from 'vue'
import I18nText from './I18nText'

describe('I18nText', () => {
  it('fills placeholders with slot content in the message order', () => {
    const wrapper = mount(I18nText, {
      props: { keypath: 'settings.reading.notesBesideHint', tag: 'p' },
      attrs: { id: 'hint' },
      slots: { setting: () => h('strong', 'Force mobile layout') },
    })
    expect(wrapper.element.tagName).toBe('P')
    expect(wrapper.attributes('id')).toBe('hint')
    expect(wrapper.find('strong').text()).toBe('Force mobile layout')
    expect(wrapper.text()).toContain('(also applies with Force mobile layout)')
  })
})
