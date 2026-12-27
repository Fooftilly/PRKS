import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import NewFilePeople from './NewFilePeople.vue'
import { createNewFileState, NEW_FILE_STATE } from './state'
import '../../../../../frontend/js/research-links.js'
import uiSource from '../../../../../frontend/js/ui.js?raw'

beforeAll(async () => {
  const nodeModule = 'node:module'
  const { createRequire } = (await import(/* @vite-ignore */ nodeModule)) as {
    createRequire: (url: string) => (id: string) => unknown
  }
  createRequire(import.meta.url)('../../../../../frontend/js/combobox-keys.js')
  // The production person matcher.
  window.eval(uiSource)
})

afterEach(() => {
  document.getElementById('work-modal')?.remove()
  vi.unstubAllGlobals()
})

it('keeps a direct name ahead of alias, partial and biography matches without losing same-name creation', async () => {
  const state = createNewFileState()
  const modal = document.createElement('div')
  modal.id = 'work-modal'
  document.body.appendChild(modal)
  vi.stubGlobal('allPersons', [
    { id: 'about', first_name: 'Ana', last_name: 'Alves', about: 'Lina Marsh' },
    { id: 'partial', first_name: 'Elina', last_name: 'Marshall' },
    { id: 'alias', first_name: 'Lina', last_name: 'Lee', aliases: 'L. M., Lina Marsh' },
    { id: 'exact', first_name: 'Lina', last_name: 'Marsh' },
  ])
  vi.stubGlobal('formatPersonComboboxSubtitle', () => '')
  const wrapper = mount(NewFilePeople, {
    attachTo: modal,
    global: { provide: { [NEW_FILE_STATE]: state } },
  })
  const input = wrapper.get<HTMLInputElement>('#upload-person-search')
  await input.setValue(' Lina Marsh ')
  const rows = wrapper.findAll('.result-item--person-pick')
  expect(rows.map(row => row.text())).toEqual(['Lina Marsh', 'Lina Lee', 'Elina Marshall', 'Ana Alves'])
  expect(wrapper.get('.result-item--create').text()).toContain('Lina Marsh')
  await rows[0].trigger('mousedown')
  expect(state.roles.value[0].person_id).toBe('exact')
  await input.setValue('Marsh')
  await wrapper.get('.prks-file-picker__clear').trigger('click')
  expect(input.element.value).toBe('')
  expect(document.activeElement).toBe(input.element)
  expect(state.roles.value).toHaveLength(1)
  state.personLocked.value = true
  await input.setValue('Pending')
  await wrapper.get('.prks-file-picker__clear').trigger('click')
  expect(input.element.value).toBe('Pending')
  wrapper.unmount()
})

it('matches and ranks an alias that differs only by case folding like an exact alias', async () => {
  const state = createNewFileState()
  const modal = document.createElement('div')
  modal.id = 'work-modal'
  document.body.appendChild(modal)
  vi.stubGlobal('allPersons', [
    { id: 'partial', first_name: 'Grosse', last_name: 'Strasseburg' },
    { id: 'alias', first_name: 'Hans', last_name: 'Weg', aliases: 'H. W., Große Straße' },
    { id: 'about', first_name: 'Ida', last_name: 'Ro', about: 'Lived on the GROSSE STRASSE' },
    { id: 'other', first_name: 'Ute', last_name: 'Kern' },
  ])
  const wrapper = mount(NewFilePeople, { attachTo: modal, global: { provide: { [NEW_FILE_STATE]: state } } })
  const input = wrapper.get<HTMLInputElement>('#upload-person-search')
  await input.setValue('GROSSE STRASSE')
  expect(wrapper.findAll('.result-item--person-pick').map(row => row.text().split('\n')[0])).toEqual([
    expect.stringContaining('Hans Weg'),
    expect.stringContaining('Grosse Strasseburg'),
    expect.stringContaining('Ida Ro'),
  ])
  await nextTick()
  input.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  await nextTick()
  expect(state.roles.value.map(role => role.person_id)).toEqual(['alias'])
  wrapper.unmount()
})

it('keeps a typed person in the form, marked as new, until the form is saved', async () => {
  const state = createNewFileState()
  const modal = document.createElement('div')
  modal.id = 'work-modal'
  document.body.appendChild(modal)
  state.persons.value = [{ id: 'lee', first_name: 'Ann', last_name: 'Lee' }]
  let answer!: (create: boolean) => void
  let stillApplies!: () => boolean
  vi.stubGlobal('prksGenerateEntityId', () => 'novel')
  vi.stubGlobal('prksConfirmCreateAnotherPerson', (_name: string, applies: () => boolean) =>
    new Promise<boolean>(resolve => {
      stillApplies = applies
      answer = resolve
    }))
  const wrapper = mount(NewFilePeople, { attachTo: modal, global: { provide: { [NEW_FILE_STATE]: state } } })
  const input = wrapper.get<HTMLInputElement>('#upload-person-search')
  const enter = () => input.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  input.element.focus()
  await input.setValue('Lee')
  const listed = wrapper.get('.result-item--person-pick')
  await input.setValue('Novel Person')
  enter()
  await nextTick()
  expect(input.element.readOnly).toBe(true)
  await listed.trigger('mousedown')
  expect(state.roles.value).toEqual([])
  await input.trigger('focus')
  expect(wrapper.find('#person-results.is-open').exists()).toBe(false)

  const opening = state.currentOpening()
  const pending = state.pendingPerson(opening)
  expect(pending).not.toBeNull()
  expect(state.pendingPerson('another opening')).toBeNull()
  expect(stillApplies()).toBe(true)
  answer(true)
  expect(await pending).toBe(true)
  await nextTick()
  expect(state.roles.value).toMatchObject([{
    person_id: 'novel', new_person: { id: 'novel', first_name: 'Novel', last_name: 'Person' },
  }])
  expect(wrapper.text()).toContain('New')
  expect(input.element.readOnly).toBe(false)
  expect(state.pendingPerson(opening)).toBeNull()

  await input.setValue('Late Person')
  enter()
  modal.dataset.prksOpenGeneration = 'next'
  state.reset()
  expect(state.personLocked.value).toBe(false)
  expect(stillApplies()).toBe(false)
  expect(state.roles.value).toEqual([])
  wrapper.unmount()
})
