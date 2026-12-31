import { clock } from '../places/place'
import { fittedSize } from '../work/pasted-picture'

/** The picture that a video shows now, and its second, or null while the browser has none. Its name is the time. */
export async function frameOf(video: HTMLVideoElement): Promise<{ picture: File; at: number } | null> {
  if (!video.videoWidth || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return null
  const canvas = document.createElement('canvas')
  const { width, height } = Object.assign(canvas, fittedSize({ width: video.videoWidth, height: video.videoHeight }))
  const pen = canvas.getContext('2d')
  if (!pen) return null
  pen.drawImage(video, 0, 0, width, height)
  // A video that plays goes on while the browser makes the file.
  const at = Math.floor(video.currentTime)
  const blob = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, 'image/jpeg', 0.9) })
  return blob && { picture: new File([blob], `${clock(at)}.jpg`, { type: blob.type }), at }
}
