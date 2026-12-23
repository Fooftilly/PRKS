import { effectScope } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import { useCopyFeedback } from './copy-feedback'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('uses the shared copy bridge and expires only the latest result', async () => {
  vi.useFakeTimers()
  const scope = effectScope()
  const { copyText, result } = scope.run(useCopyFeedback)!
  const bridge = vi.fn(async (_text: string) => {})
  vi.stubGlobal('prksCopyTextToClipboard', bridge)
  await copyText('a', 'Draft text')
  expect(bridge).toHaveBeenCalledWith('Draft text')
  expect(result.value).toEqual({ id: 'a', ok: true })
  vi.advanceTimersByTime(1800)
  bridge.mockRejectedValueOnce(new Error('Denied'))
  await copyText('b', 'Other text')
  vi.advanceTimersByTime(1000)
  expect(result.value).toEqual({ id: 'b', ok: false })
  vi.advanceTimersByTime(2000)
  expect(result.value).toBeNull()
  scope.stop()
})

it('ignores late completions after another attempt or leaving the view', async () => {
  const scope = effectScope()
  const { copyText, result } = scope.run(useCopyFeedback)!
  let finish!: () => void
  const pending = new Promise<void>((resolve) => { finish = resolve })
  vi.stubGlobal('prksCopyTextToClipboard', (text: string) => text ? pending : Promise.resolve())
  const first = copyText('a', 'Earlier')
  await copyText('b', '')
  finish()
  await first
  expect(result.value).toEqual({ id: 'b', ok: true })
  const last = copyText('c', '')
  scope.stop()
  await last
  expect(result.value).toBeNull()
})
