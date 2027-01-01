import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { takeStart } from '../add-by-identifier/start'
import { receiveForProcessing } from '../add-source/to-processing'
import { readOnly } from '../library-role/role'
import DropFiles from './DropFiles.vue'

const connected = ref(true)
vi.mock('../../components/use-connected', () => ({ useConnected: () => connected }))

const PDF = new File(['%PDF-'], 'a.pdf', { type: 'application/pdf' })
const TEXT = new File(['x'], 'a.txt', { type: 'text/plain' })
let route: { name: string; params?: Record<string, string> }
let wrapper: ReturnType<typeof mount>
const take = vi.fn()
const openModal = vi.fn()
let stop = () => {}

beforeEach(() => {
  document.body.innerHTML = '<div class="prks-tile" data-prks-tab-id="T1"><p id="page"></p></div><nav id="nav"></nav>'
  route = { name: 'folder-detail', params: { folderId: 'F-1' } }
  vi.stubGlobal('prksOwnerTabContext', () => ({ lastResolvedRoute: route, getEntity: () => ({ id: 'F-1', title: 'Harbour' }) }))
  vi.stubGlobal('openModal', openModal)
  vi.stubGlobal('prksNavigate', vi.fn())
  stop = receiveForProcessing(take)
  wrapper = mount(DropFiles, { attachTo: document.body })
})
afterEach(() => {
  wrapper.unmount()
  stop()
  takeStart()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  connected.value = true
  readOnly.value = false
})

async function send(kind: 'dragover' | 'drop' | 'dragleave', files: File[], on = 'page', types = ['Files']) {
  const event = new Event(kind, { bubbles: true, cancelable: true })
  const transfer = { types, files, items: files.map((file) => ({ kind: 'file', type: file.type })), dropEffect: '' }
  Object.defineProperty(event, 'dataTransfer', { value: transfer })
  document.getElementById(on)!.dispatchEvent(event)
  await nextTick()
  return { prevented: event.defaultPrevented, effect: transfer.dropEffect }
}
const said = () => Array.from(document.querySelectorAll('[data-drop-files] p'), (line) => line.textContent)

it('says what a drop on a folder does, and does it', async () => {
  expect(await send('dragover', [PDF, PDF, PDF])).toEqual({ prevented: true, effect: 'copy' })
  expect(said()).toEqual(['Drop to add 3 PDFs', 'They go to Files for Processing with the folder “Harbour” filled in.'])
  await send('drop', [PDF, PDF, PDF])
  expect(said()).toEqual([])
  await vi.waitFor(() => { expect(take).toHaveBeenCalled() })
  expect(take).toHaveBeenCalledExactlyOnceWith({ files: [PDF, PDF, PDF], folderId: 'F-1' })
  await send('dragover', [TEXT])
  expect(said()).toEqual(['Drop to add 1 file', 'New File opens for it with the folder “Harbour” filled in.'])
  await send('drop', [TEXT])
  expect(openModal).toHaveBeenCalledExactlyOnceWith('work-modal')
  expect(takeStart()).toEqual({ files: [TEXT], folderId: 'F-1' })
})

it('opens New File for several pictures: they are one source', async () => {
  const pictures = ['2.png', '1.png'].map((name) => new File([Uint8Array.of(0x89, 0x50, 0x4e, 0x47)], name, { type: 'image/png' }))
  await send('dragover', pictures)
  expect(said()).toEqual(['Drop to add 2 pictures as one source', 'New File opens for it with the folder “Harbour” filled in.'])
  await send('drop', pictures)
  await vi.waitFor(() => { expect(openModal).toHaveBeenCalledExactlyOnceWith('work-modal') })
  expect(take).not.toHaveBeenCalled()
  route = { name: 'processing-files' }
  await send('dragover', pictures)
  expect(said()).toEqual(['Drop to add 2 files', 'They go to Files for Processing.'])
})

it('leaves the New File alone that opened while several files were read', async () => {
  const pictures = ['1.png', '2.png'].map((name) => new File([Uint8Array.of(0x89, 0x50, 0x4e, 0x47)], name, { type: 'image/png' }))
  await send('drop', pictures)
  await send('drop', [PDF])
  await flushPromises()
  expect(openModal).toHaveBeenCalledOnce()
  expect(takeStart()).toEqual({ files: [PDF], folderId: 'F-1' })

  vi.stubGlobal('prksAnyModalOpen', () => true)
  await send('drop', pictures)
  await send('drop', [TEXT, PDF])
  await flushPromises()
  expect(openModal).toHaveBeenCalledOnce()
  expect(take).not.toHaveBeenCalled()
})

it('queues a single file on Files for Processing', async () => {
  route = { name: 'processing-files' }
  await send('drop', [PDF])
  expect(take).toHaveBeenCalledExactlyOnceWith({ files: [PDF], folderId: '' })
  expect(openModal).not.toHaveBeenCalled()
})

it('opens Files for Processing in the pane that the files were dropped on', async () => {
  stop()
  await send('drop', [PDF, PDF])
  await vi.waitFor(() => expect(window.prksNavigate).toHaveBeenCalledExactlyOnceWith('#/processing-files', { tabId: 'T1' }))
  stop = receiveForProcessing(take)
})

it('hides when the files leave the window', async () => {
  await send('dragover', [PDF])
  expect(said()).toHaveLength(2)
  await send('dragleave', [PDF])
  expect(said()).toEqual([])
})

it.each([
  ['beside the page', () => {}, 'nav'],
  ['on another page', () => { route = { name: 'work' } }, 'page'],
  ['for a Reader', () => { readOnly.value = true }, 'page'],
])('takes nothing %s, and the browser does not open the file', async (_where, prepare, on) => {
  prepare()
  expect(await send('dragover', [PDF], on)).toEqual({ prevented: true, effect: 'none' })
  expect(said()).toEqual([])
  expect((await send('drop', [PDF], on)).prevented).toBe(true)
  expect([take.mock.calls.length, openModal.mock.calls.length]).toEqual([0, 0])
})

it('says that there is no connection, and takes nothing', async () => {
  connected.value = false
  expect((await send('dragover', [PDF])).effect).toBe('none')
  expect(said()).toEqual(['PRKS has no connection', 'Files can be added when the connection is back.'])
  await send('drop', [PDF])
  expect(openModal).not.toHaveBeenCalled()
})

it('leaves other drags and other owners alone', async () => {
  expect((await send('dragover', [], 'page', ['text/plain'])).prevented).toBe(false)
  document.getElementById('page')!.addEventListener('drop', (event) => event.preventDefault())
  await send('drop', [PDF])
  // A picture of the page itself, dragged a little, comes with a file.
  document.dispatchEvent(new Event('dragstart'))
  await send('dragover', [PDF])
  expect(said()).toEqual([])
  document.dispatchEvent(new Event('dragend'))
  expect(openModal).not.toHaveBeenCalled()
})
