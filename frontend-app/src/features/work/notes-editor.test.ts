import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { startNotesEditor } from './notes-editor'

const LISTS = [
  ['fetchWorks', 'wikiWorkList'],
  ['prksOfflinePeopleFetch', 'wikiPersonList'],
  ['prksNoteRecords', 'wikiNoteList'],
  ['fetchConcepts', 'conceptHintList'],
  ['fetchArguments', 'argumentHintList'],
] as const

let reads: Record<string, () => Promise<unknown>>
let current: boolean
let kept: string[]
const initEditor = vi.fn()

beforeEach(() => {
  vi.useFakeTimers()
  current = true
  kept = []
  initEditor.mockReset()
  reads = Object.fromEntries(LISTS.map(([name]) => [name, async () => []]))
  for (const name of ['fetchWorks', 'prksOfflinePeopleFetch', 'fetchConcepts', 'fetchArguments']) {
    vi.stubGlobal(name, () => reads[name]!())
  }
  vi.stubGlobal('prksNoteRecords', { list: () => reads.prksNoteRecords!(), onChange: () => () => {} })
  for (const name of [
    'prksBuildWikiWorkMap', 'prksBuildWikiAutocompleteWorkList', 'prksBuildWikiPersonMap',
    'prksBuildWikiAutocompletePersonList', 'prksBuildWikiAutocompleteNoteList',
  ]) vi.stubGlobal(name, (rows: unknown) => rows)
  vi.stubGlobal('prksStartNotesEditor', initEditor)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function start(): Promise<void> {
  startNotesEditor({
    ctx: { setResource: (name) => kept.push(name) },
    record: { id: 'W-1', text_content: '' }, ticket: {}, isCurrent: () => current,
  })
  await vi.advanceTimersByTimeAsync(200)
}

it.each(LISTS)('keeps nothing of a late %s answer after another pane took over', async (name, resource) => {
  let answer: (rows: unknown) => void = () => {}
  reads[name] = () => new Promise((done) => { answer = done })
  await start()
  expect(kept).not.toContain(resource)
  const before = [...kept]
  current = false
  answer([])
  await vi.advanceTimersByTimeAsync(0)
  expect(kept).toEqual(before)
  expect(initEditor).not.toHaveBeenCalled()
})

it('keeps every list for the pane that still stands', async () => {
  await start()
  expect(kept).toEqual(expect.arrayContaining(LISTS.map(([, resource]) => resource)))
})
