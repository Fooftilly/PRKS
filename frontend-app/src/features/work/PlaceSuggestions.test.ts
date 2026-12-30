import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import '../../../../frontend/js/research-links.js'
import { resetPrksQueryClientForTests } from '../../query/client'
import PlaceSuggestions from './PlaceSuggestions.vue'

const places = vi.hoisted(() => ({ now: ['Shelf 1'] }))
vi.mock('../../api/copy-places', () => ({ readCopyPlaces: async () => places.now }))

afterEach(resetPrksQueryClientForTests)

it('offers the place of a book that was filed after the last opening', async () => {
  const first = mount(PlaceSuggestions, { props: { typed: '' } })
  await flushPromises()
  expect(first.text()).toBe('Shelf 1')
  first.unmount()

  places.now = ['Shelf 2']
  const second = mount(PlaceSuggestions, { props: { typed: '' } })
  await flushPromises()
  expect(second.text()).toBe('Shelf 2')
  second.unmount()
})

it('finds a place by lower case letters without accents', async () => {
  places.now = ['Kuća, polica 3', 'Office']
  const wrapper = mount(PlaceSuggestions, { props: { typed: 'kuca' } })
  await flushPromises()
  expect(wrapper.text()).toBe('Kuća, polica 3')
  wrapper.unmount()
})
