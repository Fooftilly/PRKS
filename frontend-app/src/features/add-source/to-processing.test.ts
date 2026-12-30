import { afterEach, expect, it, vi } from 'vitest'
import { receiveForProcessing, sendToProcessing } from './to-processing'

const files = [new File(['%PDF-'], 'a.pdf'), new File(['%PDF-'], 'b.pdf')]

afterEach(() => vi.unstubAllGlobals())

it('gives files to the open page and leaves it in place', async () => {
  const navigate = vi.fn()
  vi.stubGlobal('prksNavigate', navigate)
  const take = vi.fn()
  const stop = receiveForProcessing(take)
  await sendToProcessing(files, 'F-1')
  stop()
  expect(take).toHaveBeenCalledExactlyOnceWith({ files, folderId: 'F-1' })
  expect(navigate).not.toHaveBeenCalled()
})

it('opens the page in the tab that the files were dropped on', async () => {
  const navigate = vi.fn(async () => false)
  vi.stubGlobal('prksNavigate', navigate)
  await sendToProcessing(files, '', 'tab-2')
  expect(navigate).toHaveBeenCalledExactlyOnceWith('#/processing-files', { tabId: 'tab-2' })
})

it('forgets files when the user stays on the page before', async () => {
  vi.stubGlobal('prksNavigate', vi.fn(async () => false))
  await sendToProcessing(files, '')
  const take = vi.fn()
  receiveForProcessing(take)()
  expect(take).not.toHaveBeenCalled()
})
