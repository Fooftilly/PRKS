import '../../../../../frontend/js/research-links.js'
import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { createNewFileState, NEW_FILE_STATE } from './state'
import NewFileFolder from './NewFileFolder.vue'
import type { FolderRow } from './runtime'

let unmount: (() => void) | undefined

function setup(folders: FolderRow[]) {
  const state = createNewFileState()
  state.folders.value = folders
  const modal = document.createElement('div')
  modal.id = 'work-modal'
  document.body.appendChild(modal)
  const wrapper = mount(NewFileFolder, {
    attachTo: modal,
    global: { provide: { [NEW_FILE_STATE]: state } },
  })
  unmount = () => {
    wrapper.unmount()
    modal.remove()
  }
  wrapper.vm.applyFolder('')
  const search = wrapper.get<HTMLInputElement>('#work-folder-search')
  const id = wrapper.get<HTMLInputElement>('#work-folder-id')
  const results = () => wrapper.findAll('#folder-results .result-item')
  return { wrapper, state, search, id, results }
}

afterEach(() => unmount?.())

describe('New File destination', () => {
  it('ranks by name before ancestors, retaining the full catalogue and the nested ID', async () => {
    const { search, id, results, wrapper } = setup([
      { id: 'coast', title: 'Coast' },
      { id: 'notes', title: 'Field notes', parent_id: 'survey' },
      ...Array.from({ length: 85 }, (_, i) => ({ id: String(i), title: `Annual survey ${i}` })),
      { id: 'survey', title: 'Survey', parent_id: 'coast' },
    ])
    await search.setValue(' SURVEY ')
    expect(wrapper.vm.isCommitted()).toBe(false)
    expect(results()).toHaveLength(87)
    expect(results()[0].get('strong').text()).toBe('Survey')
    expect(results()[0].get('.prks-parent-option__path').text()).toBe('Coast')
    expect(results().at(-1)?.get('strong').text()).toBe('Field notes')
    await results()[0].trigger('mousedown')
    expect(id.element.value).toBe('survey')
    expect(wrapper.vm.isCommitted()).toBe(true)
  })

  it('browses alternatives with the inherited folder first and reopens after a pick', async () => {
    const { wrapper, search, id, results } = setup([
      { id: 'coast', title: 'Coast' },
      { id: 's', title: 'Survey', parent_id: 'coast' },
    ])
    wrapper.vm.applyFolder('s')
    await search.trigger('focus')
    expect(search.element.value).toBe('Survey')
    expect(wrapper.get('#work-folder-path').text()).toBe('Coast')
    expect(results()).toHaveLength(3)
    expect(results()[0].attributes('aria-current')).toBe('true')
    expect(results()[0].get('strong').text()).toBe('Survey')
    await results()[1].trigger('mousedown')
    expect(id.element.value).toBe('')
    expect(wrapper.get('#work-folder-path').text()).toBe('')
    await search.trigger('click')
    expect(wrapper.get('#folder-results').classes()).toContain('is-open')
    expect(results()[0].get('strong').text()).toBe('Uncategorized')
    await search.setValue('Coa')
    expect(results().some(row => row.attributes('aria-current'))).toBe(false)
  })

  it.each(['', 'real'])('offers exactly one default destination for ID "%s"', async real => {
    const { state, search, id, results } = setup(real ? [{ id: real, title: 'Uncategorized' }] : [])
    await search.setValue('unc')
    expect(results()).toHaveLength(1)
    await results()[0].trigger('mousedown')
    expect(id.element.value).toBe(real)
    expect(state.folderDefault.value).toBe(!real)
  })
})
