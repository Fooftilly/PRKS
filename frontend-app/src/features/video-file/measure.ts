import { saveCover, saveMeasure } from '../../api/recordings'
import { measuring } from '../sound/measure'
import { takeCardState, type WorkSound } from '../sound/recordings'
import { savePicture } from '../work/pasted-picture'
import { frameOf } from './frame'

/** A film often starts with a black picture. */
const COVER_AT = 3

export const wantsMeasure = ({ recording }: WorkSound): boolean =>
  !recording.left_out && (recording.duration_ms === null || recording.cover === null)

function comes(video: HTMLVideoElement, type: 'loadedmetadata' | 'seeked', signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const end = new AbortController()
    const settle = (came: boolean) => {
      end.abort()
      resolve(came)
    }
    video.addEventListener(type, () => settle(true), { signal: end.signal })
    video.addEventListener('error', () => settle(false), { signal: end.signal })
    signal.addEventListener('abort', () => settle(false), { signal: end.signal })
  })
}

/** Keeps the picture that `video` shows as the cover. False when there is none. */
export async function keepCover(sound: WorkSound, video: HTMLVideoElement, chosen: boolean): Promise<boolean> {
  const frame = await frameOf(video)
  if (!frame) return false
  const { url } = await savePicture(frame.picture)
  takeCardState(sound, await saveCover(sound.assetId, url.slice(url.lastIndexOf('/') + 1), chosen))
  return true
}

/** Keeps the length of a video and a first cover. A browser that cannot play the file leaves them to another one. */
export async function measureVideo(sound: WorkSound, signal: AbortSignal): Promise<void> {
  const { assetId, recording } = sound
  if (measuring.has(assetId)) return
  measuring.add(assetId)
  const video = document.createElement('video')
  try {
    video.muted = true
    video.preload = 'auto'
    video.src = recording.url
    if (!(await comes(video, 'loadedmetadata', signal)) || !Number.isFinite(video.duration) || !video.duration) return
    if (recording.duration_ms === null) {
      takeCardState(sound, await saveMeasure(assetId, Math.max(1, Math.round(video.duration * 1000)), null, signal))
    }
    if (recording.cover !== null || !video.videoWidth) return
    const seeked = comes(video, 'seeked', signal)
    video.currentTime = Math.min(COVER_AT, video.duration / 4)
    if (await seeked) await keepCover(sound, video, false)
  } finally {
    measuring.delete(assetId)
    video.removeAttribute('src')
    video.load()
  }
}
