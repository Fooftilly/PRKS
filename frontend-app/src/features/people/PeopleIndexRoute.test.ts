import '../../../../frontend/js/research-links.js'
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
  window.sessionStorage.removeItem('prks-people-library-filter')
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

it('puts the person ahead of aliases and biography mentions and shows the matching passage', async () => {
  const ada = projection.people[0]!
  const bob = projection.people[1]!
  const people = [
    { ...bob, about: 'Early research. '.repeat(30) + 'Worked with Ada Lovelace on <b>notes</b>.' },
    { ...bob, id: 'P-3', aliases: 'Ada Lovelace' },
    { ...ada, id: 'P-4', lastName: 'Lovelace-Bell' },
    ada,
  ]
  const wrapper = mount(PeopleIndexRoute, { props: { projection: { ...projection, people } } })
  mounted.push(wrapper)
  const ids = () => wrapper.findAll('[data-person-id]').map(el => el.attributes('data-person-id'))
  await wrapper.get('input').setValue('  ADA LOVELACE  ')
  expect(ids()).toEqual(['P-1', 'P-4', 'P-3', 'P-2'])
  const bio = wrapper.get('[data-person-id="P-2"]')
  expect(bio.text()).toContain('Worked with Ada Lovelace on <b>notes</b>.')
  expect(bio.find('b').exists()).toBe(false)
  expect(bio.find('.person-card-about').exists()).toBe(false)
  await wrapper.get('input').setValue('')
  expect(ids()).toEqual(['P-2', 'P-3', 'P-4', 'P-1'])
  expect(wrapper.text()).not.toContain('Worked with')
})

it('matches a biography the same way it cuts the excerpt', async () => {
  const bob = projection.people[1]!
  const about = 'Early research. '.repeat(30) + 'Studied the Große\n  Straße with Ada.'
  const wrapper = mount(PeopleIndexRoute, { props: { projection: { ...projection, people: [{ ...bob, about }] } } })
  mounted.push(wrapper)
  await wrapper.get('input').setValue('grosse strasse')
  const row = wrapper.get('[data-person-id="P-2"]')
  expect(row.text()).toContain('Studied the Große Straße with Ada.')
  expect(row.text()).not.toMatch(/^Early research/)
})
