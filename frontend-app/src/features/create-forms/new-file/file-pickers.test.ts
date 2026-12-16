import { mount, flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNewFileState, NEW_FILE_STATE } from './state'
import NewFileTags from './NewFileTags.vue'

function setup() {
  const state = createNewFileState()
  const modal = document.createElement('div')
  modal.id = 'work-modal'
  document.body.appendChild(modal)
  return { state, options: { attachTo: modal, global: { provide: { [NEW_FILE_STATE]: state } } } }
}

afterEach(() => {
  document.getElementById('work-modal')?.remove()
  vi.unstubAllGlobals()
})

describe('New File tag choices', () => {
  it('ranks exact names and aliases before partial matches and does not offer a duplicate tag', async () => {
    vi.stubGlobal('fetchTags', async () => [
      ...Array.from({ length: 45 }, (_, i) => ({ id: String(i), name: `Marsh birds ${i}` })),
      { id: 'm', name: 'Marsh' },
    ])
    vi.stubGlobal('prksTagMatchesQuery', () => true)
    vi.stubGlobal('prksTagExactMatch', (tag: { id: string }, query: string) =>
      tag.id === 'm' && ['marsh', 'wetland'].includes(query))
    const { state, options } = setup()
    const wrapper = mount(NewFileTags, options)
    const input = wrapper.get('#upload-tag-search')
    await input.setValue(' MARSH ')
    await flushPromises()
    const rows = wrapper.findAll('.result-item')
    expect(rows).toHaveLength(40)
    expect(rows[0].text()).toBe('Marsh')
    await rows[0].trigger('mousedown')
    await input.setValue('wetland')
    await flushPromises()
    expect(wrapper.find('.result-item--create').exists()).toBe(false)
    expect(wrapper.get('.result-item').text()).toContain('Already added')
    await wrapper.get('.result-item').trigger('mousedown')
    expect(state.tags.value).toEqual([{ id: 'm', name: 'Marsh' }])
    wrapper.unmount()
  })

  it('keeps a dismissed picker closed while a tag search finishes', async () => {
    let finish!: () => void
    vi.stubGlobal('fetchTags', () => new Promise(resolve => { finish = () => resolve([]) }))
    const wrapper = mount(NewFileTags, setup().options)
    await wrapper.get('#upload-tag-search').setValue('Marsh')
    expect(wrapper.vm.close()).toBe(true)
    finish()
    await flushPromises()
    expect(wrapper.get('#upload-tag-results').classes()).toContain('hidden')
    wrapper.unmount()
  })
})
