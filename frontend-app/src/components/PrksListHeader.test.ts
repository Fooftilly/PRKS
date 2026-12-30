import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { GROUP_LINK, LIBRARY_LINKS, navLinkLabel, peopleRoleLinks, PROCESSING_LINK, progressLinks, RECENT_LINK, RESEARCH_LINKS } from '../app-shell/catalog'
import PrksListHeader from './PrksListHeader.vue'

describe('PrksListHeader', () => {
  it('names every page as its sidebar link does', () => {
    const links = [RECENT_LINK, PROCESSING_LINK, GROUP_LINK, ...RESEARCH_LINKS, ...LIBRARY_LINKS, ...peopleRoleLinks(), ...progressLinks()]
    for (const link of links) {
      const label = navLinkLabel(link)
      expect(label).not.toBe('')
      expect(mount(PrksListHeader, { props: { link } }).get('h1').text()).toBe(label)
    }
  })

  it('puts title, count, search and create in this order, and leaves out what a page does not have', () => {
    const slots = { count: '<i>3</i>', search: '<input>', actions: '<button>New</button>' }
    const full = mount(PrksListHeader, { props: { link: RECENT_LINK }, slots })
    expect(full.findAll('h1, i, input, button').map((part) => part.element.tagName)).toEqual(['H1', 'I', 'INPUT', 'BUTTON'])
    const bare = mount(PrksListHeader, { props: { link: RECENT_LINK } })
    expect(bare.find('.prks-directory-header__tools').exists()).toBe(false)
    expect(bare.find('.page-header__actions').exists()).toBe(false)
  })
})
