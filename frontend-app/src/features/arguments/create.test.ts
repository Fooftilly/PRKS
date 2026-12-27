import { afterEach, expect, it, vi } from 'vitest'
import { argumentCreateFailure, createArgumentEntry, takeNewArgumentEntry } from './create'

afterEach(() => vi.unstubAllGlobals())

it('keeps the new entry for its own page while another Argument opens first', async () => {
  vi.stubGlobal('prksPromptTextDialog', vi.fn(async () => 'A new Argument'))
  vi.stubGlobal('fetchArguments', vi.fn(async () => []))
  vi.stubGlobal('createArgument', vi.fn(async () => ({ id: 'A-NEW' })))
  await createArgumentEntry({
    kind: 'argument', title: 'New Argument', failure: argumentCreateFailure('argument'),
    tabId: 'T1', open: vi.fn(), current: () => true,
  })
  expect(takeNewArgumentEntry('A-OTHER')).toBe(false)
  expect(takeNewArgumentEntry('A-NEW')).toBe(true)
  expect(takeNewArgumentEntry('A-NEW')).toBe(false)
})
