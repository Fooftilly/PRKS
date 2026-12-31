import { afterEach, expect, it, vi } from 'vitest'
import { measure } from './measure'
import { soundOfWork, takeState } from './recordings'

vi.mock('./shape', () => ({ readShape: async () => ({ length: 90, bars: [1, 2] }) }))
afterEach(() => vi.unstubAllGlobals())

it('lets every cached card show the length once it is known, and only then', async () => {
  const marked: string[] = []
  const cards = ['prksMarkWorkBrowseDisplayChanged', 'prksMarkFoldersDomainChanged', 'prksMarkPeopleDomainChanged', 'prksMarkPersonGroupsDomainChanged']
  for (const name of cards) vi.stubGlobal(name, () => marked.push(name))
  const state = { changed: 2, duration_ms: 90_000, marks: [], transcripts: [] }
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(state)))
  const sound = soundOfWork({ id: 'W-1', recording: { url: '/api/assets/AS-1/content?v=1', duration_ms: null, bars: null, marks: [], transcripts: [], changed: 1 } })!
  takeState(sound, { ...sound.recording })
  expect(marked).toEqual([])
  expect(await measure(sound, new AbortController().signal)).toBe(true)
  expect([sound.recording.duration_ms, marked]).toEqual([90_000, cards])
})
