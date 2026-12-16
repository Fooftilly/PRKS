import { mount } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import NewFilePeople from './NewFilePeople.vue'
import { createNewFileState, NEW_FILE_STATE } from './state'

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
    { id: 'alias', first_name: 'Lina', last_name: 'Lee', aliases: 'L. M.\nLina Marsh' },
    { id: 'exact', first_name: 'Lina', last_name: 'Marsh' },
  ])
  vi.stubGlobal('personMatchesComboboxQuery', () => true)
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
