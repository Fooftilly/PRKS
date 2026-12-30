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
    ada,
    { ...ada, id: 'P-4', lastName: 'Lovelace-Bell' },
  ]
  const wrapper = mount(PeopleIndexRoute, { props: { projection: { ...projection, people } } })
  mounted.push(wrapper)
  const ids = () => wrapper.findAll('[data-person-id]').map(el => el.attributes('data-person-id'))
  await wrapper.get('input').setValue('  ADA LOVELACE  ')
  expect(ids()).toEqual(['P-1', 'P-4', 'P-3', 'P-2'])
  expect(wrapper.findAll('h2').map(el => el.text())).toEqual(['L', 'Found in other details'])
  const bio = wrapper.get('[data-person-id="P-2"]')
  expect(bio.text()).toContain('Worked with Ada Lovelace on <b>notes</b>.')
  expect(bio.find('b').exists()).toBe(false)
  expect(bio.find('.person-card-about').exists()).toBe(false)
  await wrapper.get('input').setValue('')
  expect(ids()).toEqual(['P-2', 'P-3', 'P-1', 'P-4'])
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

function directory(names: readonly (readonly [string, string])[]): PeopleIndexProjection {
  return {
    ...projection,
    people: names.map(([firstName, lastName], index) => ({ ...projection.people[0]!, id: `P-${index}`, firstName, lastName })),
  }
}

it('starts a row with the last name and gives a screen reader the usual order', () => {
  const wrapper = mount(PeopleIndexRoute, {
    props: { projection: directory([['Bernard J.', 'Baars'], ['Plato', ''], ['', 'Voltaire']]) },
  })
  mounted.push(wrapper)
  const rows = wrapper.findAll('.prks-people-list__title')
  expect(rows.map(row => row.get('[aria-hidden]').text())).toEqual(['Baars, Bernard J.', 'Plato', 'Voltaire'])
  expect(rows.map(row => row.get('.prks-sr-only').text())).toEqual(['Bernard J. Baars', 'Plato', 'Voltaire'])
  expect(wrapper.findAll('h2').map(el => el.text())).toEqual(['B', 'P', 'V'])
  expect(wrapper.find('[role="toolbar"]').exists()).toBe(false)
})

it('orders a name by its first letter when a sign of transliteration stands before it', () => {
  const wrapper = mount(PeopleIndexRoute, {
    props: { projection: directory([['Lila', 'Abu-Lughod'], ['Theodor', 'Adorno'], ['Émile', 'Zola'], ['Muhammad', 'ʿAbduh']]) },
  })
  mounted.push(wrapper)
  expect(wrapper.findAll('h2').map(el => el.text())).toEqual(['A', 'Z'])
  expect(wrapper.findAll('.prks-people-list__title [aria-hidden]').map(el => el.text())).toEqual(
    ['ʿAbduh, Muhammad', 'Abu-Lughod, Lila', 'Adorno, Theodor', 'Zola, Émile'])
})

it('jumps to a letter, is one stop for Tab, and hides letters that a filter leaves empty', async () => {
  const many = Array.from({ length: 49 }, (_, index) => ['Ana', `Baars ${index}`] as const)
  const wrapper = mount(PeopleIndexRoute, {
    attachTo: document.body,
    props: { projection: directory([['', '50 Cent'], ...many, ['Mira', 'Čolić'], ['Ion', 'Þór'], ['Иво', 'Андрић']]) },
  })
  mounted.push(wrapper)
  const buttons = () => wrapper.findAll<HTMLButtonElement>('[role="toolbar"] button')
  const usable = () => buttons().filter(button => !button.element.disabled).map(button => button.text())
  expect(buttons()).toHaveLength(29)
  expect(usable()).toEqual(['#', 'B', 'C', 'Þ', 'Kyrillisch'])
  expect(buttons().filter(button => button.element.tabIndex === 0).map(button => button.text())).toEqual(['#'])

  buttons()[0]!.element.focus()
  await buttons()[0]!.trigger('keydown', { key: 'ArrowRight' })
  expect(document.activeElement?.textContent).toBe('B')
  await wrapper.get('[role="toolbar"] button:focus').trigger('keydown', { key: 'End' })
  expect(document.activeElement?.textContent).toBe('Kyrillisch')
  await wrapper.get('[role="toolbar"] button:focus').trigger('click')
  expect(document.activeElement?.tagName).toBe('H2')
  expect(document.activeElement?.textContent).toBe('Kyrillisch')

  await wrapper.get('input').setValue('mira')
  expect(buttons().map(button => button.text())).toEqual(['C'])
})
