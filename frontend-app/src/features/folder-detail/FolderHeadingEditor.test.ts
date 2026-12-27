import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { detailEditOwnerKey } from '../detail-edit-leave'
import { resetPageLeaveGuardForTests, pageLeaveGuard } from '../../lifecycle/page-leave-guard'
import { readOnly } from '../library-role/role'
import FolderHeadingEditor from './FolderHeadingEditor.vue'

const patch = vi.fn()
const show = vi.fn(async () => {})
const folders = [
  { id: 'F1', title: 'Maps', parent_id: null },
  { id: 'F2', title: 'Notes', parent_id: null },
  { id: 'F3', title: 'Inner', parent_id: 'F2' },
]

function open() {
  const owner = { tabId: 'T1', ui: {} as { folderEditing?: boolean } }
  const wrapper = mount(FolderHeadingEditor, {
    attachTo: document.body,
    props: {
      folder: { id: 'F1', title: 'Maps', description: 'Old', children: [], works: [], source: { id: 'F1', parent_id: null } },
      generation: 1,
      tabId: 'T1',
    },
    global: { provide: { [detailEditOwnerKey as symbol]: owner } },
  })
  return { wrapper, owner, name: wrapper.get('input'), description: wrapper.get('textarea') }
}

beforeEach(() => {
  patch.mockReset().mockResolvedValue(undefined)
  show.mockClear()
  Object.assign(window, { patchFolder: patch, prksShowFolderEdit: show, fetchFolders: async () => folders })
})
afterEach(() => {
  readOnly.value = false
  resetPageLeaveGuardForTests()
  document.body.replaceChildren()
})

describe('Folder name and description fields', () => {
  it('sends only the changed field, with what it opened on', async () => {
    const { wrapper, name } = open()
    await name.setValue('  Charts ')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(patch).toHaveBeenCalledWith('F1', { title: 'Charts' }, { shown: { title: 'Maps', description: 'Old' } })
    expect(show).toHaveBeenCalledWith('F1', 'Charts')
    expect(wrapper.emitted('done')).toHaveLength(1)
  })

  it('names no title when only the description is saved', async () => {
    const { wrapper, description } = open()
    await description.setValue('New')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(patch).toHaveBeenCalledWith('F1', { description: 'New' }, expect.anything())
    expect(show).toHaveBeenCalledWith('F1', undefined)
  })

  it('closes when the role becomes Reader, but keeps text that was not saved', async () => {
    const untouched = open()
    readOnly.value = true
    await flushPromises()
    expect(untouched.wrapper.emitted('done')).toHaveLength(1)
    readOnly.value = false
    await flushPromises()
    const typed = open()
    await typed.name.setValue('Charts')
    readOnly.value = true
    await flushPromises()
    expect(typed.wrapper.emitted('done')).toBeUndefined()
    expect(typed.wrapper.get('button[type="submit"]').attributes()).toHaveProperty('data-prks-edit')
  })

  it('warns on a reload until the edit is stored', async () => {
    const { wrapper, name } = open()
    let stored!: () => void
    patch.mockReturnValueOnce(new Promise<void>((resolve) => { stored = resolve }))
    show.mockImplementationOnce(async () => { expect(pageLeaveGuard().held()).toEqual([]) })
    await name.setValue('Charts')
    await wrapper.get('form').trigger('submit')
    expect(pageLeaveGuard().held()).toHaveLength(1)
    stored()
    await flushPromises()
    expect(show).toHaveBeenCalledOnce()
  })

  it('leaves the editor of another folder in the pane alone when a late save ends', async () => {
    const { wrapper, owner, name } = open()
    let stored!: () => void
    patch.mockReturnValueOnce(new Promise<void>((resolve) => { stored = resolve }))
    await name.setValue('Charts')
    await wrapper.get('form').trigger('submit')
    wrapper.unmount()
    owner.ui.folderEditing = true
    stored()
    await flushPromises()
    expect(owner.ui.folderEditing).toBe(true)
    expect(show).toHaveBeenCalledWith('F1', 'Charts')
  })

  it('closes without a save when nothing changed', async () => {
    const { wrapper } = open()
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(patch).not.toHaveBeenCalled()
    expect(wrapper.emitted('done')).toHaveLength(1)
  })

  it('refuses a name another folder at the same level has, and allows it at another level', async () => {
    const { wrapper, name } = open()
    await flushPromises()
    await name.setValue('notes')
    expect(name.attributes('aria-invalid')).toBe('true')
    await wrapper.get('form').trigger('submit')
    expect(patch).not.toHaveBeenCalled()
    await name.setValue('Inner')
    expect(name.attributes('aria-invalid')).toBeUndefined()
  })

  it('keeps the typed text after a change elsewhere, and the next Save replaces that change', async () => {
    const { wrapper, name } = open()
    patch.mockRejectedValueOnce(Object.assign(new Error('Changed elsewhere: Atlas'), {
      code: 'changed_elsewhere', field: 'title', current: 'Atlas',
    }))
    await name.setValue('Charts')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.text()).toContain('Atlas')
    expect(name.element.value).toBe('Charts')
    expect(wrapper.emitted('done')).toBeUndefined()
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(patch).toHaveBeenLastCalledWith('F1', { title: 'Charts' }, { shown: { title: 'Atlas', description: 'Old' } })
    expect(wrapper.emitted('done')).toHaveLength(1)
  })

  it('warns on a reload while text is changed, also after a quiet refresh of the page', async () => {
    const { wrapper, owner, description } = open()
    expect(pageLeaveGuard().held()).toEqual([])
    await description.setValue('New')
    expect(pageLeaveGuard().held()).toHaveLength(1)
    owner.ui = {}
    pageLeaveGuard().releaseTab('T1')
    await wrapper.setProps({ generation: 2 })
    expect(owner.ui.folderEditing).toBe(true)
    expect(pageLeaveGuard().held()).toHaveLength(1)
    wrapper.unmount()
    expect(pageLeaveGuard().held()).toEqual([])
    expect(owner.ui.folderEditing).toBe(false)
  })
})
