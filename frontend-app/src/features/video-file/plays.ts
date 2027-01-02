import { playsSomewhere } from './formats'

/** `here`: this browser plays the video, and another one may not. `sound`: it plays without the picture. `unknown`: it did not answer. */
export type Plays = 'yes' | 'here' | 'sound' | 'no' | 'unknown'

const ANSWER_MS = 10_000

/** Whether this browser plays a video of this device. The format alone does not tell what is in it. */
export async function browserPlays(file: File): Promise<Plays> {
  const video = document.createElement('video')
  const url = URL.createObjectURL(file)
  let waits = 0
  try {
    const plays = await new Promise<boolean | null>((resolve) => {
      waits = window.setTimeout(() => resolve(null), ANSWER_MS)
      video.onloadedmetadata = () => resolve(true)
      video.onerror = () => resolve(false)
      video.preload = 'metadata'
      video.src = url
    })
    if (plays === null) return 'unknown'
    if (!plays) return 'no'
    if (!video.videoWidth) return 'sound'
    return playsSomewhere(file.type) ? 'here' : 'yes'
  } finally {
    window.clearTimeout(waits)
    video.onerror = null
    video.removeAttribute('src')
    video.load()
    URL.revokeObjectURL(url)
  }
}
