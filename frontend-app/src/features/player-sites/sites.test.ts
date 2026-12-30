import { afterEach, expect, it, vi } from 'vitest'
import { playerSites, readPlayerSites, takePlayerSites } from './sites'

afterEach(() => { vi.unstubAllGlobals() })

it('keeps the answer to a change when an older read ends after it, and asks once at a time', async () => {
  const answers: Array<(value: Response) => void> = []
  vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => { answers.push(resolve) }))
  const answer = (off: string[]) => new Response(JSON.stringify({ off, added: [] }), { status: 200 })
  const first = readPlayerSites()
  void readPlayerSites()
  await vi.waitFor(() => expect(answers).toHaveLength(1))
  takePlayerSites({ off: ['ted'], added: [] })
  answers[0]!(answer([]))
  await first
  expect(playerSites.value?.off).toEqual(['ted'])
  const second = readPlayerSites()
  await vi.waitFor(() => expect(answers).toHaveLength(2))
  answers[1]!(answer(['vimeo']))
  await second
  expect(playerSites.value?.off).toEqual(['vimeo'])
})
