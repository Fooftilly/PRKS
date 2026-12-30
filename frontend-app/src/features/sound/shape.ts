/**
 * The sound shape of a recording: how loud each of its equal parts is. The
 * browser reads it, because it can decode what it plays, and PRKS keeps it.
 */
/** The parts of Mediabunny that are used here (`frontend/vendor/mediabunny/`). */
interface Sample {
  allocationSize(options: { planeIndex: number; format: 'f32' }): number
  copyTo(to: Float32Array, options: { planeIndex: number; format: 'f32' }): void
  close(): void
}
interface Track {
  canDecode(): Promise<boolean>
  computeDuration(): Promise<number>
}
export interface SoundReader {
  ALL_FORMATS: unknown
  UrlSource: new (url: string, options: { getRetryDelay: (previousAttempts: number) => number | null }) => object
  Input: new (options: { formats: unknown; source: object }) => { getPrimaryAudioTrack(): Promise<Track | null>; dispose(): void }
  AudioSampleSink: new (track: Track) => { samplesAtTimestamps(times: readonly number[]): AsyncIterable<Sample | null> }
}

export const BARS = 600
/** A few short looks into each part tell its loudness, so two hours take seconds and not minutes. */
const LOOKS = 6

let library: Promise<SoundReader> | null = null

function load(): Promise<SoundReader> {
  library ??= new Promise<SoundReader>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = '/vendor/mediabunny/mediabunny.min.js'
    script.onload = () => {
      if (window.Mediabunny) resolve(window.Mediabunny)
      else reject(new Error('The sound reader did not load.'))
    }
    script.onerror = () => {
      script.remove()
      reject(new Error('The sound reader could not be loaded.'))
    }
    document.head.appendChild(script)
  }).catch((error: unknown) => {
    library = null
    throw error
  })
  return library
}

export interface SoundShape {
  /** Seconds. */
  length: number
  /** 0 to 255 each. */
  bars: number[]
}

/** Loudness as the ear takes it: a square root lifts what is quiet. */
export function barsOf(powers: readonly number[]): number[] {
  const loudest = Math.max(...powers)
  return powers.map((power) => (loudest > 0 ? Math.round(255 * Math.sqrt(Math.sqrt(power / loudest))) : 0))
}

function powerOf(values: Float32Array): number {
  let sum = 0
  for (const value of values) sum += value * value
  return values.length ? sum / values.length : 0
}

/** Null when this browser cannot decode the file. */
export async function readShape(url: string, signal: AbortSignal): Promise<SoundShape | null> {
  const { Input, UrlSource, ALL_FORMATS, AudioSampleSink } = await load()
  signal.throwIfAborted()
  const source = new UrlSource(url, { getRetryDelay: (attempts) => (attempts < 3 ? 1 : null) })
  const input = new Input({ formats: ALL_FORMATS, source })
  const stop = () => { input.dispose() }
  signal.addEventListener('abort', stop)
  try {
    const track = await input.getPrimaryAudioTrack()
    if (!track || !(await track.canDecode())) return null
    const length = await track.computeDuration()
    if (!(length > 0)) return null
    const count = Math.min(BARS, Math.max(1, Math.ceil(length * 10)))
    const looks = Array.from({ length: count * LOOKS }, (_, look) => (look + 0.5) * (length / (count * LOOKS)))
    const powers = new Array<number>(count).fill(0)
    let look = 0
    for await (const sample of new AudioSampleSink(track).samplesAtTimestamps(looks)) {
      signal.throwIfAborted()
      if (sample) {
        // `f32` holds every channel: two speakers can be on one channel each.
        const values = new Float32Array(sample.allocationSize({ planeIndex: 0, format: 'f32' }) / 4)
        sample.copyTo(values, { planeIndex: 0, format: 'f32' })
        sample.close()
        const bar = Math.floor(look / LOOKS)
        powers[bar] = Math.max(powers[bar]!, powerOf(values))
      }
      look += 1
    }
    return { length, bars: barsOf(powers) }
  } finally {
    signal.removeEventListener('abort', stop)
    input.dispose()
  }
}
