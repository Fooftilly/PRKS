/**
 * Asks the YouTube player in its frame for the time, and moves it. PRKS sends the
 * messages of YouTube's own player interface itself, so no script of YouTube runs in PRKS.
 */
export const YOUTUBE_ORIGIN = 'https://www.youtube.com'

const ASK_MS = 500
const ASKS = 40

export interface VideoPlayer {
  /** Seconds, or null while the player has not told them. */
  time(): number | null
  /** 0 while it is not known. */
  length(): number
  /** Plays from there. */
  seek(seconds: number): void
  stop(): void
}

/** `onLength`: the player told how long the video is, once. */
export function youtubePlayer(frame: HTMLIFrameElement, onLength?: (length: number) => void): VideoPlayer {
  let time: number | null = null
  let length = 0
  let heard = false
  /** Asked for before the player listened. */
  let wanted: number | null = null
  let asks = 0
  let asking: ReturnType<typeof setInterval> | undefined

  const send = (message: object) => {
    frame.contentWindow?.postMessage(JSON.stringify({ ...message, id: 1, channel: 'widget' }), YOUTUBE_ORIGIN)
  }
  const quiet = () => { clearInterval(asking) }
  const ask = () => {
    if (asks >= ASKS) return quiet()
    asks += 1
    send({ event: 'listening' })
  }
  const start = () => {
    quiet()
    heard = false
    asks = 0
    ask()
    asking = setInterval(ask, ASK_MS)
  }
  const command = (func: string, args: unknown[] = []) => { send({ event: 'command', func, args }) }
  const playFrom = (seconds: number) => {
    time = seconds
    command('seekTo', [seconds, true])
    command('playVideo')
  }

  const hear = (event: MessageEvent) => {
    if (event.origin !== YOUTUBE_ORIGIN || event.source !== frame.contentWindow || typeof event.data !== 'string') return
    let info: unknown
    try {
      info = (JSON.parse(event.data) as { info?: unknown } | null)?.info
    } catch {
      return
    }
    if (!info || typeof info !== 'object') return
    quiet()
    heard = true
    if (wanted !== null) playFrom(wanted)
    wanted = null
    const { currentTime, duration } = info as { currentTime?: unknown; duration?: unknown }
    if (Number.isFinite(currentTime) && (currentTime as number) >= 0) time = currentTime as number
    if (Number.isFinite(duration) && (duration as number) > 0) {
      const first = !length
      length = duration as number
      if (first) onLength?.(length)
    }
  }

  window.addEventListener('message', hear)
  frame.addEventListener('load', start)
  return {
    time: () => time,
    length: () => length,
    seek(seconds) {
      if (heard) return playFrom(seconds)
      time = seconds
      wanted = seconds
    },
    stop() {
      quiet()
      window.removeEventListener('message', hear)
      frame.removeEventListener('load', start)
    },
  }
}

/** The address of a YouTube player that answers {@link youtubePlayer}. */
export function listening(src: string): string {
  const url = new URL(src)
  url.searchParams.set('enablejsapi', '1')
  url.searchParams.set('origin', window.location.origin)
  return url.href
}
