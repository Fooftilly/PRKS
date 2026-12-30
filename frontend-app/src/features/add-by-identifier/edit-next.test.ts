import { afterEach, expect, it, vi } from 'vitest'
import { editIfAsked, editOnOpen } from './edit-next'

afterEach(() => vi.unstubAllGlobals())

it('opens the editor once, when the server has the file and its page still has the focus', async () => {
  let shown = 'W-1'
  const setMode = vi.fn()
  vi.stubGlobal('prksSetWorkDetailsMode', setMode)
  vi.stubGlobal('prksGetFocusedTabContext', () => ({ getEntity: () => ({ id: shown }) }))
  let arrived: (there: boolean) => void = () => {}
  vi.stubGlobal('prksWaitForWorkOnServer', () => new Promise(resolve => { arrived = resolve }))
  const settle = async (there: boolean, showing = 'W-1') => {
    editOnOpen('W-1')
    shown = showing
    const done = editIfAsked('W-1')
    expect(setMode).not.toHaveBeenCalled()
    arrived(there)
    await done
  }

  await settle(false)
  await settle(true, 'W-2')
  expect(setMode).not.toHaveBeenCalled()
  editOnOpen('W-1')
  await editIfAsked('W-2')
  shown = 'W-1'
  const done = editIfAsked('W-1')
  arrived(true)
  await done
  await editIfAsked('W-1')
  expect(setMode).toHaveBeenCalledExactlyOnceWith('metadata')
})
