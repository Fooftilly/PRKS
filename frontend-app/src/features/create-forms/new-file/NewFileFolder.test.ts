import '../../../../../frontend/js/research-links.js'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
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

afterEach(() => {
  unmount?.()
  vi.unstubAllGlobals()
})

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

  it('finds a nested folder by its full path', async () => {
    const { search, id, results } = setup([
      { id: 'coast', title: 'Coast' },
      { id: 'survey', title: 'Survey', parent_id: 'coast' },
    ])
    await search.setValue('coast → SURVEY')
    expect(results()[0].get('strong').text()).toBe('Survey')
    expect(results()[0].get('.prks-parent-option__path').text()).toBe('Coast')
    await results()[0].trigger('mousedown')
    expect(id.element.value).toBe('survey')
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

  it('offers no other folder in place of a chosen folder that the catalogue lacks', async () => {
    const { search, id, results } = setup([{ id: 'coast', title: 'Coast' }])
    id.element.value = 'gone'
    search.element.value = 'Survey'
    await search.trigger('focus')
    expect(results().map(row => row.text()).join()).not.toMatch(/Coast|Uncategorized/)
  })

  it('only offers creation for a typed, available root name and commits the returned ID', async () => {
    const create = vi.fn().mockResolvedValue('new')
    vi.stubGlobal('createFolder', create)
    vi.stubGlobal('fetchFolders', async () => [{ id: 'new', title: 'Shore' }])
    const { wrapper, search, id } = setup([{ id: 'coast', title: 'Coast' }])
    const button = () => wrapper.find('.prks-file-create-folder')
    expect(button().exists()).toBe(false)
    for (const title of ['  ', 'uncategorized', ' COAST ']) {
      await search.setValue(title)
      expect(button().exists()).toBe(false)
    }
    await search.setValue('Coa')
    expect(button().attributes('title')).toContain('Coa')
    expect(button().classes()).toContain('prks-btn--compact')
    await search.setValue(' Shore ')
    expect(button().classes()).not.toContain('prks-btn--compact')
    expect(button().text()).toContain('Shore')
    await button().trigger('click')
    await flushPromises()
    expect(create).toHaveBeenCalledTimes(1)
    expect(id.element.value).toBe('new')
    expect(search.element.value).toBe('Shore')
    expect(button().exists()).toBe(false)
  })

  it('returns keyboard focus to the Folder field after a quick-create', async () => {
    vi.stubGlobal('createFolder', vi.fn().mockResolvedValue('new'))
    vi.stubGlobal('fetchFolders', async () => [{ id: 'new', title: 'Shore' }])
    const { wrapper, search, id } = setup([{ id: 'coast', title: 'Coast' }])
    await search.setValue('Shore')
    const button = wrapper.get<HTMLButtonElement>('.prks-file-create-folder')
    button.element.focus()
    await button.trigger('click')
    await flushPromises()
    expect(id.element.value).toBe('new')
    expect(wrapper.find('.prks-file-create-folder').exists()).toBe(false)
    expect(document.activeElement).toBe(search.element)
  })

  it('puts a quick-created folder back after an abandoned search', async () => {
    vi.stubGlobal('createFolder', vi.fn().mockResolvedValue('new'))
    vi.stubGlobal('fetchFolders', async () => [{ id: 'new', title: 'Shore' }])
    const { wrapper, search, id } = setup([{ id: 'coast', title: 'Coast' }])
    search.element.focus()
    await search.setValue('Shore')
    await wrapper.get('.prks-file-create-folder').trigger('click')
    await flushPromises()
    await search.setValue('Coa')
    expect(id.element.value).toBe('')
    wrapper.vm.close()
    expect([id.element.value, search.element.value]).toEqual(['new', 'Shore'])
  })

  it('does not let a pending folder create replace a newer choice', async () => {
    let finish!: (id: string) => void
    vi.stubGlobal('createFolder', () => new Promise<string>(resolve => { finish = resolve }))
    const coast = { id: 'coast', title: 'Coast' }
    vi.stubGlobal('fetchFolders', async () => [coast, { id: 'new', title: 'Shore' }])
    const { wrapper, search, id, results } = setup([coast])
    await search.setValue('Shore')
    await wrapper.get('.prks-file-create-folder').trigger('click')
    await search.setValue('Coast')
    await results()[0].trigger('mousedown')
    finish('new')
    await flushPromises()
    expect(id.element.value).toBe('coast')
    expect(search.element.value).toBe('Coast')
  })

  it('drops the picked folder, or the default, once other text is typed', async () => {
    const { wrapper, search, id, results } = setup([{ id: 'coast', title: 'Coast' }])
    expect(wrapper.vm.isCommitted()).toBe(true)
    await search.setValue('Coa')
    expect(wrapper.vm.isCommitted()).toBe(false)
    await results()[0].trigger('mousedown')
    expect(id.element.value).toBe('coast')
    await search.setValue('Ethics')
    expect(id.element.value).toBe('')
    expect(wrapper.vm.isCommitted()).toBe(false)
  })

  it.each(['', 'real'])('offers exactly one default destination for ID "%s"', async real => {
    const { state, search, id, results } = setup(real ? [{ id: real, title: 'Uncategorized' }] : [])
    await search.setValue('unc')
    expect(results()).toHaveLength(1)
    await results()[0].trigger('mousedown')
    expect(id.element.value).toBe(real)
    expect(state.folderDefault.value).toBe(!real)
  })

  it('is a required field that shows its own error', async () => {
    const { wrapper, state, search } = setup([])
    expect(search.attributes('aria-required')).toBe('true')
    state.errors.file = 'Another field'
    await nextTick()
    expect(search.attributes('aria-invalid')).toBeUndefined()
    state.errors.folder = 'Choose a folder'
    await nextTick()
    expect(search.attributes('aria-invalid')).toBe('true')
    expect(search.attributes('aria-describedby')?.split(' ')).toContain('work-folder-error')
    expect(wrapper.get('#work-folder-error').text()).toBe('Choose a folder')
  })
})
