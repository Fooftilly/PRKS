import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  beginPageLabelsRead, pageLabelsBridge, publishPageLabels, resetPageLabelsForTest, watchPageLabels,
} from './session'
import type { PageLabelsState } from '../../api/page-labels'

const WORK = `W-${'A'.repeat(32)}`
const BODY = { page_index: 1, style: 'decimal' as const, prefix: '', first_number: 1 }

function state(changes: Partial<PageLabelsState> = {}): PageLabelsState {
  return {
    work_id: WORK, page_count: 3, revision: 1, document_version: '0123456789abcdef', source: 'custom',
    ranges: [BODY], native_ranges: [], pdf_current: true, ...changes,
  }
}

function answering(...bodies: Array<PageLabelsState | 'offline'>) {
  const fetchMock = vi.fn(async () => {
    const next = bodies.shift()
    if (!next || next === 'offline') throw new TypeError('offline')
    return new Response(JSON.stringify({ ...next, asset_id: 'AS-1' }), { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

afterEach(() => {
  resetPageLabelsForTest()
  vi.unstubAllGlobals()
})

describe('page labels session', () => {
  it('gives a watcher the labels PRKS holds', async () => {
    answering(state())
    const shown: Array<string[] | null> = []
    watchPageLabels(WORK, (labels) => shown.push(labels))
    await settle()
    expect(shown).toEqual([['', '1', '2']])
  })

  it('gives null without a connection', async () => {
    answering('offline')
    const shown: Array<string[] | null> = []
    watchPageLabels(WORK, (labels) => shown.push(labels))
    await settle()
    expect(shown).toEqual([null])
  })

  it('keeps the labels it read when a later read gets no answer', async () => {
    answering(state(), 'offline')
    const first: Array<string[] | null> = []
    const second: Array<string[] | null> = []
    watchPageLabels(WORK, (labels) => first.push(labels))
    await settle()
    watchPageLabels(WORK, (labels) => second.push(labels))
    await settle()
    expect(first).toEqual([['', '1', '2']])
    expect(second).toEqual([['', '1', '2']])
  })

  it('gives null when no page has a label', async () => {
    answering(state({ source: 'none', ranges: [] }))
    const shown: Array<string[] | null> = []
    watchPageLabels(WORK, (labels) => shown.push(labels))
    await settle()
    expect(shown).toEqual([null])
  })

  it('tells every watcher of the Work about a save, and no other Work', async () => {
    answering(state(), state(), state({ work_id: 'W-other', ranges: [] }))
    const first: Array<string[] | null> = []
    const second: Array<string[] | null> = []
    const other: Array<string[] | null> = []
    watchPageLabels(WORK, (labels) => first.push(labels))
    watchPageLabels(WORK, (labels) => second.push(labels))
    watchPageLabels('W-other', (labels) => other.push(labels))
    await settle()
    publishPageLabels(state({ revision: 2, ranges: [{ ...BODY, style: 'roman_lower' }] }))
    expect(first.at(-1)).toEqual(['', 'i', 'ii'])
    expect(second.at(-1)).toEqual(['', 'i', 'ii'])
    expect(other.at(-1)).toBeNull()
  })

  it('keeps a save over a read that started before it', async () => {
    let release: (value: Response) => void = () => {}
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { release = resolve })))
    const shown: Array<string[] | null> = []
    watchPageLabels(WORK, (labels) => shown.push(labels))
    publishPageLabels(state({ revision: 2, ranges: [{ ...BODY, style: 'roman_lower' }] }))
    release(new Response(JSON.stringify({ ...state(), asset_id: 'AS-1' }), { status: 200 }))
    await settle()
    expect(shown.at(-1)).toEqual(['', 'i', 'ii'])
  })

  it('drops the read of a stopped watcher when the Work is watched again', async () => {
    const releases: Array<(value: Response) => void> = []
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { releases.push(resolve) })))
    const answer = (changes: Partial<PageLabelsState>): Response =>
      new Response(JSON.stringify({ ...state(changes), asset_id: 'AS-1' }), { status: 200 })
    const first: Array<string[] | null> = []
    const stop = watchPageLabels(WORK, (labels) => first.push(labels))
    stop()
    const later: Array<string[] | null> = []
    watchPageLabels(WORK, (labels) => later.push(labels))
    await settle()
    releases[0](answer({ revision: 1 }))
    await settle()
    expect(later).toEqual([])
    releases[1](answer({ revision: 2, ranges: [{ ...BODY, style: 'roman_lower' }] }))
    await settle()
    expect(first).toEqual([])
    expect(later).toEqual([['', 'i', 'ii']])
  })

  it('shows the newest of two reads of one Work, whichever answers last', async () => {
    const releases: Array<(value: Response) => void> = []
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { releases.push(resolve) })))
    const answer = (changes: Partial<PageLabelsState>): Response =>
      new Response(JSON.stringify({ ...state(changes), asset_id: 'AS-1' }), { status: 200 })
    const shown: Array<string[] | null> = []
    watchPageLabels(WORK, (labels) => shown.push(labels))
    watchPageLabels(WORK, () => {})
    await settle()
    releases[1](answer({ revision: 2, ranges: [{ ...BODY, style: 'roman_lower' }] }))
    await settle()
    releases[0](answer({ revision: 1 }))
    await settle()
    expect(shown).toEqual([['', 'i', 'ii']])
  })

  it('drops the answer of a read when a save was published after the read began', async () => {
    answering(state())
    const shown: Array<string[] | null> = []
    watchPageLabels(WORK, (labels) => shown.push(labels))
    await settle()
    const read = beginPageLabelsRead()
    publishPageLabels(state({ revision: 2, ranges: [{ ...BODY, style: 'roman_lower' }] }))
    publishPageLabels(state(), read)
    expect(shown.at(-1)).toEqual(['', 'i', 'ii'])
  })

  it('shows the answer of the newest read', async () => {
    answering(state())
    const shown: Array<string[] | null> = []
    watchPageLabels(WORK, (labels) => shown.push(labels))
    await settle()
    const older = beginPageLabelsRead()
    const newer = beginPageLabelsRead()
    publishPageLabels(state({ ranges: [{ ...BODY, style: 'roman_lower' }] }), newer)
    publishPageLabels(state({ source: 'none', ranges: [] }), older)
    expect(shown.at(-1)).toEqual(['', 'i', 'ii'])
  })

  it('shows a later revision of the document from a read that began earlier', async () => {
    answering(state())
    const shown: Array<string[] | null> = []
    watchPageLabels(WORK, (labels) => shown.push(labels))
    await settle()
    const older = beginPageLabelsRead()
    const newer = beginPageLabelsRead()
    publishPageLabels(state(), newer)
    publishPageLabels(state({ revision: 2, ranges: [{ ...BODY, style: 'roman_lower' }] }), older)
    expect(shown.at(-1)).toEqual(['', 'i', 'ii'])
  })

  it('keeps a later revision of the document over an earlier one from a read that began later', async () => {
    answering(state({ revision: 0, source: 'none', ranges: [] }))
    const shown: Array<string[] | null> = []
    watchPageLabels(WORK, (labels) => shown.push(labels))
    await settle()
    const older = beginPageLabelsRead()
    const newer = beginPageLabelsRead()
    publishPageLabels(state({ revision: 2, ranges: [{ ...BODY, style: 'roman_lower' }] }), older)
    publishPageLabels(state({ revision: 1 }), newer)
    expect(shown).toEqual([null, ['', 'i', 'ii']])
    publishPageLabels(state({ revision: 0, document_version: 'fedcba9876543210', source: 'none', ranges: [] }), newer)
    expect(shown.at(-1)).toBeNull()
  })

  it('shows the answer of a read when a later read got no answer', async () => {
    answering(state({ revision: 0, source: 'none', ranges: [] }), 'offline')
    const first: Array<string[] | null> = []
    const second: Array<string[] | null> = []
    watchPageLabels(WORK, (labels) => first.push(labels))
    await settle()
    const read = beginPageLabelsRead()
    watchPageLabels(WORK, (labels) => second.push(labels))
    await settle()
    publishPageLabels(state(), read)
    expect(first.at(-1)).toEqual(['', '1', '2'])
    expect(second.at(-1)).toEqual(['', '1', '2'])
  })

  it('keeps a newer revision of the document over the answer of an older save', async () => {
    answering(state({ revision: 2, ranges: [{ ...BODY, style: 'roman_lower' }] }))
    const shown: Array<string[] | null> = []
    watchPageLabels(WORK, (labels) => shown.push(labels))
    await settle()
    publishPageLabels(state({ revision: 1 }))
    expect(shown.at(-1)).toEqual(['', 'i', 'ii'])
    publishPageLabels(state({ revision: 0, document_version: 'fedcba9876543210', source: 'none', ranges: [] }))
    expect(shown.at(-1)).toBeNull()
  })

  it('stops a watcher and reads again for the next one', async () => {
    const fetchMock = answering(state(), state({ source: 'none', ranges: [] }))
    const shown: Array<string[] | null> = []
    const stop = watchPageLabels(WORK, (labels) => shown.push(labels))
    await settle()
    stop()
    publishPageLabels(state({ revision: 9 }))
    expect(shown).toHaveLength(1)
    const later: Array<string[] | null> = []
    watchPageLabels(WORK, (labels) => later.push(labels))
    await settle()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(later).toEqual([null])
  })

  it('does not open without a mounted editor', () => {
    expect(pageLabelsBridge().open({ id: WORK })).toBe(false)
    expect(pageLabelsBridge().reference(['iv'], 1)).toBe('Page iv (PDF 1)')
  })
})
