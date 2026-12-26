import { mount } from '@vue/test-utils'
import { h } from 'vue'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import CreateFormsHost from './features/create-forms/CreateFormsHost.vue'
import ModalHost from './modal/ModalHost.vue'
import { resetDialogsForTest } from './modal/dialogs'
import { type ClassicContext, closeClassicPage, loadClassicPage, openClassicPage, page } from './test-support/classic-page'

type Classic = (...args: unknown[]) => unknown

let ctx: ClassicContext
let host: { unmount: () => void }
const call = (name: string, ...args: unknown[]) => (page[name] as Classic)(...args)
const dialog = (id: string) => document.getElementById(`${id}-modal`)!
const shown = (id: string) => !dialog(id).classList.contains('hidden')
const field = (id: string) => document.getElementById(id) as HTMLInputElement
const type = (id: string, value: string) => {
  field(id).value = value
  field(id).dispatchEvent(new Event('input', { bubbles: true }))
}
const ready = (id: string) => vi.waitFor(() => expect(dialog(id).inert).toBeFalsy())

beforeAll(async () => {
  await loadClassicPage()
  page.prksNavigate = () => true
})
beforeEach(() => {
  ctx = openClassicPage()
  document.body.insertAdjacentHTML('beforeend', '<button id="opener"></button><div id="modal-backdrop" class="hidden"></div>')
  host = mount(ModalHost, { attachTo: document.body, slots: { default: () => h(CreateFormsHost) } })
})
afterEach(async () => {
  call('closeModals')
  host.unmount()
  resetDialogsForTest()
  vi.restoreAllMocks()
  await closeClassicPage()
})

it('a dialog asks before it drops what the user typed, and opens blank the next time', async () => {
  call('openModal', 'folder-modal')
  await ready('folder')
  expect(shown('folder')).toBe(true)
  type('folder-title', 'Fens')
  expect(call('requestModalClose', 'button')).toBe(false)
  expect(shown('folder')).toBe(true)
  document.getElementById('prks-modal-unsaved-confirm-discard')!.click()
  expect(shown('folder')).toBe(false)
  call('openModal', 'folder-modal')
  await ready('folder')
  expect(field('folder-title').value).toBe('')
  expect(call('requestModalClose', 'button')).not.toBe(false)
  expect(shown('folder')).toBe(false)
})

it('a dialog opened again while the last save runs can be saved', async () => {
  const create = vi.spyOn(page as unknown as { createFolder: () => Promise<string> }, 'createFolder').mockReturnValue(new Promise(() => {}))
  const save = document.getElementById('save-folder-btn') as HTMLButtonElement
  for (const title of ['Fens', 'Moors']) {
    call('openModal', 'folder-modal')
    await ready('folder')
    type('folder-title', title)
    await vi.waitFor(() => expect(save.disabled).toBe(false))
    save.click()
    await vi.waitFor(() => expect(create.mock.lastCall as unknown[] | undefined).toEqual([title, '', expect.anything()]))
    call('closeModals')
  }
})

it('a new subfolder starts in the open folder, and the focus goes back to its button', async () => {
  const opener = document.getElementById('opener')!
  call('prksOpenNewFolderFromDetail', { id: 'F1', title: 'Surveys' }, opener)
  await ready('folder')
  expect(field('folder-parent-id').value).toBe('F1')
  call('closeModals')
  expect(document.activeElement).toBe(opener)
})

it('New Folder on a Folder page starts in that Folder, and the parent can be cleared', async () => {
  ctx.beginRoute({ name: 'folder-detail', params: { folderId: 'F1' } })
  ctx.setEntity('folder', { id: 'F1', title: 'Surveys' })
  call('openModal', 'folder-modal')
  await ready('folder')
  expect([field('folder-parent-id').value, field('folder-parent-search').value]).toEqual(['F1', 'Surveys'])
  document.querySelector<HTMLElement>('.prks-parent-clear')!.click()
  expect([field('folder-parent-id').value, field('folder-parent-search').value]).toEqual(['', ''])
  call('closeModals')
  call('openModal', 'folder-modal')
  await ready('folder')
  expect(call('requestModalClose', 'button')).not.toBe(false)
  expect(shown('folder')).toBe(false)
})

it.each([
  ['another page', { name: 'folders', params: {} }],
  ['a Folder that is still loading', { name: 'folder-detail', params: { folderId: 'F2' } }],
])('New Folder starts at the top level on %s', async (_page, route) => {
  ctx.beginRoute(route)
  ctx.setEntity('folder', { id: 'F1', title: 'Surveys' })
  call('openModal', 'folder-modal')
  await ready('folder')
  expect([field('folder-parent-id').value, field('folder-parent-search').value]).toEqual(['', ''])
})

it('a group made on the Groups page opens there, and the next one made elsewhere does not', () => {
  ctx.beginRoute({ name: 'people-groups' })
  const target = () => call('prksTakePersonGroupCreateNavigation')
  call('prksOpenNewGroupModalFromGroupsPage', ctx)
  expect(shown('group')).toBe(true)
  expect(target()).toEqual({ mode: 'owner', tabId: 'main' })
  call('prksOpenNewGroupModalFromGroupsPage', ctx)
  call('closeModals')
  call('openModal', 'group-modal')
  expect(target()).toEqual({ mode: 'unscoped' })
})
