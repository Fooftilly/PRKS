import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { highlightMeanings, meaningById, readHighlightMeanings, registerHighlightMeanings, saveHighlightMeanings, type HighlightMeaning } from './highlight-meanings'

const THESIS: HighlightMeaning = { id: 'claim', name: 'Thesis', icon: 'star', color: '#5eead4' }
const EVIDENCE: HighlightMeaning = { id: 'evidence', name: '', icon: 'check', color: '#86efac' }
const STORED = 'prks.highlights.v1:a'

let account: { key: string } | null
let removals: number
let stop: () => void

async function start(settings: () => Promise<unknown>): Promise<void> {
  stop?.()
  window.prksLoadAppSettings = settings as never
  stop = registerHighlightMeanings(window)
  await flushPromises()
}

const names = () => highlightMeanings.value.map(({ name }) => name)
const answer = (list: unknown) => async () => ({ highlight_meanings: list })

beforeEach(() => {
  account = { key: 'a' }
  removals = 0
  localStorage.clear()
  vi.stubGlobal('prksBrowserScope', { current: () => account, resolve: async () => account })
  vi.stubGlobal('prksScopeRemovalGeneration', () => removals)
})

afterEach(() => {
  stop()
  vi.unstubAllGlobals()
})

describe('the highlight colors', () => {
  it('come from the server, a standard name from the language of the reader', async () => {
    await start(answer([THESIS, EVIDENCE]))
    expect(names()).toEqual(['Thesis', 'Evidence'])
    expect(meaningById('question')).toBeNull()
  })

  it('come from the copy in this browser without a connection', async () => {
    await start(answer([THESIS, EVIDENCE]))
    window.prksHighlightMeanings!.choose('evidence')
    await start(answer([EVIDENCE]))
    localStorage.setItem(STORED, JSON.stringify({ list: [THESIS, EVIDENCE], last: 'evidence' }))
    await start(async () => { throw new TypeError('offline') })
    expect(names()).toEqual(['Thesis', 'Evidence'])
    expect(window.prksHighlightMeanings!.chosen()).toBe('evidence')
  })

  it.each([[[]], [[{ ...THESIS, color: '#000000' }]], [[{ ...THESIS, icon: 'constructor' }]], ['x'], [undefined]])('stay when a list cannot be read: %j', async (list) => {
    await start(answer([THESIS]))
    await start(answer(list))
    expect(names()).toEqual(['Thesis'])
  })

  it('offer the first one when the last one is gone', async () => {
    await start(answer([THESIS, EVIDENCE]))
    window.prksHighlightMeanings!.choose('evidence')
    await start(answer([THESIS]))
    expect(window.prksHighlightMeanings!.chosen()).toBe('claim')
  })

  it('tell the reader when the list or the last color changes', async () => {
    await start(answer([THESIS, EVIDENCE]))
    window.prksHighlightMeanings!.choose('claim')
    const heard = vi.fn()
    const off = window.prksHighlightMeanings!.subscribe(heard)
    window.prksHighlightMeanings!.choose('evidence')
    vi.stubGlobal('prksPatchAppSettings', async (patch: object) => patch)
    await saveHighlightMeanings([EVIDENCE])
    expect(heard).toHaveBeenCalledTimes(2)
    off()
    window.prksHighlightMeanings!.choose('claim')
    expect(heard).toHaveBeenCalledTimes(2)
  })

  it('are not saved, here or in the copy, while the server did not give them', async () => {
    account = { key: 'b' }
    const copy = JSON.stringify({ list: [EVIDENCE], last: '' })
    await start(async () => ({}))
    localStorage.setItem('prks.highlights.v1:b', copy)
    const patch = vi.fn(async (body: object) => body)
    vi.stubGlobal('prksPatchAppSettings', patch)
    await expect(saveHighlightMeanings([THESIS])).rejects.toThrow()
    expect(patch).not.toHaveBeenCalled()
    window.prksHighlightMeanings!.choose('claim')
    expect(JSON.parse(localStorage.getItem('prks.highlights.v1:b')!)).toEqual({ list: [EVIDENCE], last: 'claim' })
    window.prksLoadAppSettings = answer([THESIS]) as never
    await expect(readHighlightMeanings()).resolves.toBe(true)
    await saveHighlightMeanings([THESIS, EVIDENCE])
    expect(names()).toEqual(['Thesis', 'Evidence'])
  })

  it('follow a change in another tab', async () => {
    await start(answer([THESIS]))
    localStorage.setItem(STORED, JSON.stringify({ list: [EVIDENCE], last: '' }))
    window.dispatchEvent(new StorageEvent('storage', { key: STORED, newValue: 'x' }))
    expect(names()).toEqual(['Evidence'])
  })
})

describe('the copy in this browser', () => {
  it('has a name that sign-out knows', async () => {
    await start(answer([THESIS]))
    expect(localStorage.getItem(STORED)).not.toBeNull()
    expect(window.prksHighlightMeaningStoredNames!('a').keys).toEqual([STORED])
  })

  it('is not written again after another tab removed the data of the account', async () => {
    await start(answer([THESIS]))
    localStorage.clear()
    account = { key: 'b' }
    window.prksHighlightMeanings!.choose('claim')
    expect(localStorage.getItem('prks.highlights.v1:b')).not.toBeNull()
    localStorage.clear()
    removals = 1
    window.prksHighlightMeanings!.choose('claim')
    expect(localStorage.length).toBe(0)
  })
})
