import { reactive } from 'vue'
import { saveMeasure } from '../../api/recordings'
import { readShape, type SoundShape } from './shape'
import { recordingChanged, type WorkSound } from './recordings'

/** A larger file is read only when the user asks for its shape. */
const MOST_UNASKED = 200 * 1024 * 1024

/** The files that this page reads now, for every pane that shows them. */
export const measuring = reactive(new Set<string>())

export const readUnasked = (sound: WorkSound): boolean =>
  sound.recording.duration_ms === null && sound.recording.byte_size <= MOST_UNASKED

/** The length as the player of this browser knows it. */
function lengthOf(url: string, signal: AbortSignal): Promise<number> {
  return new Promise((resolve) => {
    const audio = new Audio()
    const end = () => {
      resolve(Number.isFinite(audio.duration) ? audio.duration : 0)
      signal.removeEventListener('abort', end)
      audio.removeAttribute('src')
      audio.load()
    }
    signal.addEventListener('abort', end)
    audio.onloadedmetadata = audio.onerror = () => {
      audio.onloadedmetadata = audio.onerror = null
      end()
    }
    audio.preload = 'metadata'
    audio.src = url
  })
}

/**
 * Reads the length and the sound shape and keeps them. False when this browser
 * cannot read the shape. A shape that failed for another reason rejects, after the length is kept.
 */
export async function measure(sound: WorkSound, signal: AbortSignal): Promise<boolean> {
  const { assetId, recording } = sound
  if (measuring.has(assetId)) return true
  measuring.add(assetId)
  try {
    let failure: unknown = null
    const shape: SoundShape | null = await readShape(recording.url, signal).catch((error: unknown) => {
      failure = error
      return null
    })
    signal.throwIfAborted()
    const length = shape?.length ?? await lengthOf(recording.url, signal)
    signal.throwIfAborted()
    if (!length) {
      if (failure) throw failure
      return false
    }
    const duration = Math.max(1, Math.round(length * 1000))
    const changed = await saveMeasure(assetId, duration, shape?.bars ?? null, signal)
    recording.duration_ms = duration
    if (shape) recording.bars = shape.bars
    recordingChanged(sound, changed)
    if (failure) throw failure
    return !!shape
  } finally {
    measuring.delete(assetId)
  }
}
