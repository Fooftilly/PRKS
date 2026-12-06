import { mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { bundledCatalogs } from '../../i18n/catalog'
import { createI18nRuntime } from '../../i18n/runtime'
import { installLocaleReactivity } from '../../i18n/vue'
import PeopleIndexRoute from './PeopleIndexRoute.vue'
import type { PeopleIndexProjection } from './projection'

const original = window.prksI18n
const mounted: VueWrapper[] = []

beforeEach(() => {
  window.localStorage.clear()
  const runtime = createI18nRuntime({
    catalogs: { en: bundledCatalogs().en!, de: { common: { role: { author: 'Verfasser' } } } },
    locales: [
      { code: 'en', nativeName: 'English', dir: 'ltr' },
      { code: 'de', nativeName: 'Deutsch', dir: 'ltr' },
    ],
    storage: null,
    languages: () => ['de'],
  })
  window.prksI18n = runtime
  installLocaleReactivity(runtime)
})

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount()
  window.prksI18n = original
})

const projection: PeopleIndexProjection = {
  availability: 'ready',
  roleFilter: '',
  generation: 1,
  people: [
    { id: 'P-1', firstName: 'Ada', lastName: 'Lovelace', aliases: '', about: '', lifespan: '', roles: ['Author'], groups: [] },
    { id: 'P-2', firstName: 'Bob', lastName: 'Smith', aliases: '', about: '', lifespan: '', roles: ['Editor'], groups: [] },
  ],
}

it('filters by the role label the list shows and by the stored role', async () => {
  const wrapper = mount(PeopleIndexRoute, { props: { projection }, attachTo: document.body })
  mounted.push(wrapper)
  const input = wrapper.get('input')
  for (const text of ['verfasser', 'Author']) {
    await input.setValue(text)
    expect(wrapper.findAll('.prks-people-list__row').map((row) => row.text())).toEqual([expect.stringContaining('Lovelace')])
  }
})
