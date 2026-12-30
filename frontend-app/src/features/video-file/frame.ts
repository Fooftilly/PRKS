import { clock } from '../places/place'

/** The picture that a video shows now, or null while the browser has none. Its name is the time. */
export async function frameOf(video: HTMLVideoElement): Promise<File | null> {
  const { videoWidth: width, videoHeight: height } = video
  if (!width || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return null
  const canvas = document.createElement('canvas')
  Object.assign(canvas, { width, height })
  canvas.getContext('2d')?.drawImage(video, 0, 0)
  const blob = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, 'image/jpeg', 0.9) })
  return blob && new File([blob], `${clock(Math.floor(video.currentTime))}.jpg`, { type: blob.type })
}
