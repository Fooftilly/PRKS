import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import PrksKindSelects from './PrksKindSelects.vue'

afterEach(() => {
  window.prksI18n!.setPreference('en')
  vi.unstubAllGlobals()
})

it.each([undefined, { formats: new Map<string, number>(), types: new Map([['film', 2]]) }])('writes the document types in a new language', async (counts) => {
  vi.stubGlobal('PRKS_DOC_TYPES', [{ value: 'film', get label() { return window.prksI18n!.t('types.docType.film') } }])
  const wrapper = mount(PrksKindSelects, { props: { format: '', type: '', ...(counts ? { counts } : {}) } })
  const film = () => wrapper.get('[data-prks-role="type-filter"] option[value="film"]').text()
  expect(film()).not.toContain('⟦')
  window.prksI18n!.setPreference('en-XA')
  await flushPromises()
  expect(film()).toContain('⟦')
})
