import { afterEach, describe, expect, it, vi } from 'vitest'
import { measure } from './measure'
import { barsOf, readShape } from './shape'
import { loudestPart, quietParts, shapeText } from './shape-text'

describe('the sound shape', () => {
  it('counts the loudest part as full, and keeps silence at zero', () => {
    expect(barsOf([1, 1 / 16, 0])).toEqual([255, 128, 0])
    expect(barsOf([0, 0])).toEqual([0, 0])
  })

  const bars = Array.from({ length: 100 }, (_, index) => (index < 10 ? 5 : index >= 40 && index < 45 ? 250 : index >= 90 ? 0 : 120))

  it('says in words where it is loud and where it is quiet', () => {
    expect(loudestPart(bars, 1000)).toEqual({ from: 400, to: 450 })
    expect(quietParts(bars, 1000)).toEqual([{ from: 0, to: 100 }, { from: 900, to: 1000 }])
    expect(shapeText(bars, 1000)).toBe('The loudest part is 6:40 to 7:30. Quiet parts: 0:00 to 1:40 and 15:00 to 16:40.')
  })

  it('leaves out short pauses, and tells a silent recording', () => {
    expect(quietParts([200, 3, 200, 200], 8)).toEqual([])
    expect(shapeText([200, 3, 200, 200], 8)).toContain('no long quiet parts')
    expect(shapeText([0, 0], 100)).toBe('The recording is silent.')
  })
})

describe('reading a recording', () => {
  /** `frames[look]` holds the interleaved values of both channels. */
  const reader = (frame: (look: number) => number[]) => ({
    ALL_FORMATS: [],
    UrlSource: class {},
    Input: class {
      async getPrimaryAudioTrack() { return { canDecode: async () => true, computeDuration: async () => 1 } }
      dispose() {}
    },
    AudioSampleSink: class {
      async* samplesAtTimestamps(times: readonly number[]) {
        for (const look of times.keys()) {
          const values = frame(look)
          const part = (format: string) => (format === 'f32' ? values : values.filter((_, index) => index % 2 === 0))
          yield {
            allocationSize: ({ format }: { format: string }) => part(format).length * 4,
            copyTo: (to: Float32Array, { format }: { format: string }) => to.set(part(format)),
            close() {},
          }
        }
      }
    },
  })
  /** The script tag "loads" at once, or fails. */
  const scripts = (loads: boolean) => vi.spyOn(document.head, 'appendChild').mockImplementation((node) => {
    const script = node as unknown as HTMLScriptElement
    queueMicrotask(() => { if (loads) script.onload?.(new Event('load')); else script.onerror?.(new Event('error')) })
    return node
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('keeps the length when the reader does not load, and tells the failure', async () => {
    scripts(false)
    vi.stubGlobal('Audio', class {
      duration = 60
      onloadedmetadata: (() => void) | null = null
      set src(_: string) { queueMicrotask(() => this.onloadedmetadata?.()) }
      removeAttribute() {}
      load() {}
    })
    const sent: unknown[] = []
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)))
      return new Response('{"changed":7,"duration_ms":60000,"marks":[],"transcripts":[]}', { headers: { 'Content-Type': 'application/json' } })
    })
    const recording = { url: '/sound', format: 'mp3', content_type: 'audio/mpeg', byte_size: 1, duration_ms: null, bars: null, marks: [], changed: 0 }
    await expect(measure({ workId: 'W-1', assetId: 'AS-1', recording } as unknown as Parameters<typeof measure>[0], new AbortController().signal))
      .rejects.toThrow('could not be loaded')
    expect(sent).toEqual([{ duration_ms: 60_000, bars: null }])
    expect(recording).toMatchObject({ duration_ms: 60_000, changed: 7 })
  })

  it('hears a speaker who is on the second channel only', async () => {
    scripts(true)
    vi.stubGlobal('Mediabunny', reader((look) => (look < 30 ? [0, 0.5, 0, 0.5] : [0, 0, 0, 0])))
    const shape = await readShape('/sound', new AbortController().signal)
    expect(shape!.bars).toEqual([255, 255, 255, 255, 255, 0, 0, 0, 0, 0])
  })
})
