import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import editorBaseSource from '../../../../frontend/js/editor-base.js?raw'

interface State { loading?: { shown: boolean } | null }
interface EditorBase {
  reading: <T>(state: State, repaint: () => void, read: () => Promise<T>) => Promise<T>
  missingText: (state: State, keys: Record<'loading' | 'loadFailed' | 'unavailable', string>) => string
}

const KEYS = { loading: 'loading', loadFailed: 'failed', unavailable: 'offline' }

function base(): EditorBase {
  return (window as unknown as { prksEditorBase: EditorBase }).prksEditorBase
}

function held(): { read: () => Promise<void>; answer: () => void } {
  let answer = () => {}
  const done = new Promise<void>((resolve) => { answer = resolve })
  return { read: () => done, answer: () => answer() }
}

beforeAll(() => { window.eval(editorBaseSource) })

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('prksI18n', { t: (key: string) => key })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('a Details editor without a base', () => {
  it('says nothing at first, that it loads after 300 ms, and never offline while online', async () => {
    vi.stubGlobal('prksOfflineRuntimeState', () => 'online')
    const state: State = {}
    const { read, answer } = held()
    const repaint = vi.fn()
    const text = () => base().missingText(state, KEYS)
    const run = base().reading(state, repaint, read)
    expect(text()).toBe('')
    await vi.advanceTimersByTimeAsync(299)
    expect([text(), repaint.mock.calls.length]).toEqual(['', 0])
    await vi.advanceTimersByTimeAsync(1)
    expect([text(), repaint.mock.calls.length]).toEqual(['loading', 1])
    answer()
    await run
    expect(text()).toBe('failed')
  })

  it('does not say that it loads when the answer is quick', async () => {
    const repaint = vi.fn()
    await base().reading({}, repaint, async () => {})
    await vi.advanceTimersByTimeAsync(1000)
    expect(repaint).not.toHaveBeenCalled()
  })

  it('stays loading until the newest read is done', async () => {
    vi.stubGlobal('prksOfflineRuntimeState', () => 'online')
    const state: State = {}
    const [first, second] = [held(), held()]
    const runs = [base().reading(state, () => {}, first.read)]
    await vi.advanceTimersByTimeAsync(400)
    runs.push(base().reading(state, () => {}, second.read))
    first.answer()
    await runs[0]
    expect(base().missingText(state, KEYS)).toBe('loading')
    second.answer()
    await runs[1]
    expect(state.loading).toBeNull()
  })

  it.each(['offline', 'reconnecting'])('says offline when PRKS is %s', (now) => {
    vi.stubGlobal('prksOfflineRuntimeState', () => now)
    expect(base().missingText({}, KEYS)).toBe('offline')
    expect(base().missingText({ loading: { shown: true } }, KEYS)).toBe('offline')
  })
})
