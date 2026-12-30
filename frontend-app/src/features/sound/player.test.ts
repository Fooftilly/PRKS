import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeAudio, useFakeAudio } from './test-audio'

const sound = { workId: 'W-1', assetId: 'AS-1', title: 'Interview', url: '/api/assets/AS-1/content?v=1' }
const other = { workId: 'W-2', assetId: 'AS-2', title: 'Song', url: '/api/assets/AS-2/content?v=1' }
const places: [string, number][] = []
let online = true
let p: typeof import('./player')

beforeEach(async () => {
  vi.resetModules()
  useFakeAudio()
  places.length = 0
  online = true
  vi.stubGlobal('prksReadingPlaces', { save: (id: string, view: { page: number }) => places.push([id, view.page]) })
  vi.stubGlobal('fetch', async () => {
    if (!online) throw new TypeError('Failed to fetch')
    return new Response(null)
  })
  p = await import('./player')
})
afterEach(() => {
  p.stop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('the player', () => {
  it('starts at the asked time once the file is known', () => {
    p.play(sound, 90)
    expect(p.player.time).toBe(90)
    FakeAudio.last.know(7200)
    expect(FakeAudio.last.currentTime).toBe(90)
    expect(p.player).toMatchObject({ playing: true, length: 7200, time: 90 })
  })

  it('jumps in the file that it holds, and does not load it again', () => {
    p.play(sound, 0)
    FakeAudio.last.know(100)
    const audio = FakeAudio.last
    p.play({ ...sound, title: 'Interview, part 1' }, 50)
    expect(FakeAudio.last).toBe(audio)
    expect(audio.currentTime).toBe(50)
    expect(p.player.sound?.title).toBe('Interview, part 1')
    p.skip(-80)
    expect(audio.currentTime).toBe(0)
    p.seek(999)
    expect(audio.currentTime).toBe(100)
  })

  it('keeps the place while it plays, on pause and when another sound takes over', () => {
    vi.useFakeTimers()
    p.play(sound, 0)
    FakeAudio.last.know(100)
    vi.advanceTimersByTime(11_000)
    FakeAudio.last.reach(11.4)
    expect(places).toEqual([['AS-1', 12]])
    FakeAudio.last.reach(12)
    expect(places).toHaveLength(1)
    p.pause()
    expect(places.at(-1)).toEqual(['AS-1', 13])
    p.toggle()
    FakeAudio.last.reach(40)
    p.play(other, 0)
    expect(places.at(-1)).toEqual(['AS-1', 41])
    expect(p.player.sound).toMatchObject(other)
  })

  it('plays no sound together with a preview', () => {
    p.play(sound, 0)
    const page = FakeAudio.last
    const [first, second] = [new FakeAudio(), new FakeAudio()] as unknown as (HTMLMediaElement & FakeAudio)[]
    for (const preview of [first!, second!]) {
      void preview.play()
      p.previewPlays(preview)
    }
    expect([page.paused, first!.paused, second!.paused]).toEqual([true, true, false])
    p.toggle()
    expect([page.paused, second!.paused]).toEqual([false, true])
  })

  it('starts again from the beginning after the end', () => {
    p.play(sound, 0)
    FakeAudio.last.know(100)
    FakeAudio.last.reach(100)
    p.pause()
    expect(places.at(-1)).toEqual(['AS-1', 1])
  })

  it('tells a lost connection from a file that the browser cannot play, and goes on at the same time', async () => {
    p.play(sound, 0)
    FakeAudio.last.know(100)
    FakeAudio.last.reach(30)
    FakeAudio.last.error = { code: 2 }
    FakeAudio.last.tell('error')
    expect(p.player).toMatchObject({ problem: 'offline', playing: false })
    p.toggle()
    expect(p.player.problem).toBe(null)
    FakeAudio.last.currentTime = 0
    FakeAudio.last.know(100)
    expect(FakeAudio.last.currentTime).toBe(30)
    FakeAudio.last.error = { code: 4 }
    FakeAudio.last.tell('error')
    await vi.waitFor(() => expect(p.player.problem).toBe('unplayable'))
    p.toggle()
    expect(p.player.problem).toBe(null)
    FakeAudio.last.error = { code: 4 }
    online = false
    FakeAudio.last.tell('error')
    await vi.waitFor(() => expect(p.player.problem).toBe('offline'))
  })

  it('stops when the session ends, and leaves no place for the next account', () => {
    let tell = (_event: { type: string }) => {}
    vi.stubGlobal('prksBrowserScope', { subscribe: (fn: typeof tell) => { tell = fn; return () => {} } })
    const off = p.registerSoundPlayer(window)
    p.play(sound, 0)
    FakeAudio.last.know(100)
    FakeAudio.last.reach(20)
    places.length = 0
    tell({ type: 'signed-out' })
    expect(p.player.sound).toBe(null)
    expect(FakeAudio.last.paused).toBe(true)
    expect(places).toEqual([])
    off()
  })
})
