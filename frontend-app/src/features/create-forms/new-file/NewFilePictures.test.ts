import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createNewFileState, NEW_FILE_STATE } from './state'
import NewFilePictures from './NewFilePictures.vue'

const picture = (name: string) => new File([Uint8Array.from([0xff, 0xd8, 0xff])], name)

function show() {
  document.body.innerHTML = '<div id="work-modal" data-prks-open-generation="1"></div>'
  const state = createNewFileState()
  const list = mount(NewFilePictures, { global: { provide: { [NEW_FILE_STATE]: state } } })
  return { state, list, modal: document.getElementById('work-modal')! }
}
beforeEach(() => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:picture')
  vi.spyOn(URL, 'revokeObjectURL').mockReturnValue()
})
afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('the pictures of a new source', () => {
  it('takes more pictures while its window is open', async () => {
    const { state, list } = show()
    await list.vm.add([picture('2.jpg'), picture('1.jpg')])
    expect(state.pictures.value.map(({ name }) => name)).toEqual(['1.jpg', '2.jpg'])
  })

  it.each([
    ['opens for another source', ({ modal }: ReturnType<typeof show>) => { modal.dataset.prksOpenGeneration = '2' }],
    ['closes', ({ modal }: ReturnType<typeof show>) => { modal.classList.add('hidden') }],
    ['shows another kind of source', ({ list }: ReturnType<typeof show>) => { list.unmount() }],
  ])('drops pictures that are still read when the window %s', async (_, leave) => {
    const shown = show()
    const adding = shown.list.vm.add([picture('1.jpg')])
    leave(shown)
    await adding
    await flushPromises()
    expect(shown.state.pictures.value).toEqual([])
  })
})
