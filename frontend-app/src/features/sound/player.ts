/**
 * The one player of recordings in this page. It belongs to no route, so the
 * sound goes on while the user writes in a note or looks at another page. A
 * video plays in the element of its own page and ends with it.
 */
import { reactive, readonly } from 'vue'
import { soundIsThere } from '../../api/recordings'

export interface PlayableSound {
  readonly workId: string
  readonly assetId: string
  readonly title: string
  readonly url: string
  /** A further file of the source, not its main file. */
  readonly further?: boolean
  /** The element that shows a video. Its page gives it the address. */
  readonly screen?: HTMLVideoElement
}

export type SoundProblem = 'offline' | 'unplayable'

const state = reactive({
  sound: null as PlayableSound | null,
  playing: false,
  /** Seconds. */
  time: 0,
  length: 0,
  rate: 1,
  problem: null as SoundProblem | null,
})
export const player = readonly(state)

export const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const
const SAVE_EVERY_MS = 10_000

let audio: HTMLAudioElement | null = null
/** What plays now: `audio`, or the element of a video. */
let media: HTMLMediaElement | null = null
const heard = new WeakSet<HTMLMediaElement>()
/** A player with its own controls, in Files for Processing. */
let preview: HTMLMediaElement | null = null
/** Where the file starts once the browser knows it. */
let startAt = 0
let savedAt = 0

/** Keeps where a recording of `length` seconds stopped; at its end, the next time starts it again. */
export function savePlace(assetId: string, seconds: number, length: number): void {
  if (window.prksGetPdfRememberLastPageEnabled?.() === false) return
  const ended = length > 0 && seconds >= length - 1
  // A reading place counts from 1, and this one counts seconds.
  window.prksReadingPlaces?.save(assetId, { page: Math.floor(ended ? 0 : seconds) + 1 }, Date.now())
}

function keepPlace(): void {
  if (!state.sound || state.problem) return
  savedAt = Date.now()
  savePlace(state.sound.assetId, state.time, state.length)
}

function listen(element: HTMLMediaElement): void {
  if (heard.has(element)) return
  heard.add(element)
  const on = (type: keyof HTMLMediaElementEventMap, run: () => void) => {
    element.addEventListener(type, () => { if (element === media) run() })
  }
  const readLength = () => {
    if (Number.isFinite(element.duration)) state.length = element.duration
  }
  on('loadedmetadata', () => {
    readLength()
    if (startAt) element.currentTime = startAt
    startAt = 0
  })
  on('durationchange', readLength)
  on('timeupdate', () => {
    if (startAt) return
    state.time = element.currentTime
    if (state.playing && Date.now() - savedAt >= SAVE_EVERY_MS) keepPlace()
  })
  on('playing', () => { state.playing = true })
  on('pause', () => {
    // The event of the file before can come after the next one started.
    if (!element.paused) return
    state.playing = false
    keepPlace()
  })
  on('error', () => {
    if (!state.sound) return
    startAt = state.time
    state.playing = false
    if (element.error?.code === MediaError.MEDIA_ERR_NETWORK) state.problem = 'offline'
    else void findProblem(state.sound.url)
  })
}

function elementOf(sound: PlayableSound): HTMLMediaElement {
  if (!audio && !sound.screen) {
    audio = new Audio()
    audio.preload = 'metadata'
  }
  setMediaKeys()
  const element = sound.screen ?? audio!
  listen(element)
  return element
}

/** A file that did not come at all has the same error as one that the browser cannot play. */
async function findProblem(url: string): Promise<void> {
  const found = await soundIsThere(url) ? 'unplayable' : 'offline'
  if (state.sound?.url === url && media?.error) state.problem = found
}

let keysSet = false
/** The keys for sound on a keyboard, and the controls of a phone's lock screen. */
function setMediaKeys(): void {
  if (keysSet) return
  keysSet = true
  const keys = navigator.mediaSession as MediaSession | undefined
  if (!keys) return
  const set = (action: MediaSessionAction, run: (details: MediaSessionActionDetails) => void) => {
    try {
      keys.setActionHandler(action, run)
    } catch { /* This browser has no such key. */ }
  }
  set('play', () => { void resume() })
  set('pause', pause)
  set('seekbackward', (details) => skip(-(details.seekOffset ?? 10)))
  set('seekforward', (details) => skip(details.seekOffset ?? 10))
}

async function resume(): Promise<void> {
  const element = media
  if (!state.sound || !element) return
  if (element.error) {
    state.problem = null
    element.load()
  }
  element.playbackRate = state.rate
  preview?.pause()
  try {
    await element.play()
  } catch { /* The error event tells why, and a pause that came first is no error. */ }
}

/** Plays `sound` from `at`, in place of the one that plays now. */
export function play(sound: PlayableSound, at: number): void {
  const now = state.sound
  if (now?.assetId !== sound.assetId || now.url !== sound.url || now.screen !== sound.screen) {
    stop()
    Object.assign(state, { sound, time: at, length: 0, problem: null })
    media = elementOf(sound)
    startAt = at
    if (!sound.screen) media.src = sound.url
    else if (media.readyState >= HTMLMediaElement.HAVE_METADATA) {
      startAt = 0
      state.length = Number.isFinite(media.duration) ? media.duration : 0
      media.currentTime = at
    }
    if (navigator.mediaSession && typeof MediaMetadata === 'function') navigator.mediaSession.metadata = new MediaMetadata({ title: sound.title })
  } else {
    state.sound = sound
    seek(at)
  }
  void resume()
}

export function pause(): void {
  media?.pause()
}

/** `started` plays now, so every other sound of this page stops. */
export function previewPlays(started: HTMLMediaElement): void {
  if (preview !== started) preview?.pause()
  preview = started
  pause()
}

export function toggle(): void {
  if (state.playing) pause()
  else void resume()
}

export function seek(to: number): void {
  if (!state.sound || !media) return
  const time = Math.max(0, state.length ? Math.min(to, state.length) : to)
  state.time = time
  if (media.readyState < HTMLMediaElement.HAVE_METADATA) startAt = time
  else media.currentTime = time
  if (!state.playing) keepPlace()
}

export function skip(by: number): void {
  seek(state.time + by)
}

export function setRate(rate: number): void {
  state.rate = rate
  if (media) media.playbackRate = rate
}

/** Ends the sound and lets go of the file. */
export function stop(): void {
  if (!state.sound) return
  if (state.playing) keepPlace()
  state.sound = null
  state.playing = false
  media?.pause()
  if (media === audio) {
    audio?.removeAttribute('src')
    audio?.load()
  }
  media = null
}

export function registerSoundPlayer(target: Window): () => void {
  const off = target.prksBrowserScope?.subscribe?.((event) => {
    if (event.type === 'signed-out' || event.type === 'retired') {
      // The place of another account is not this one's.
      state.problem = 'offline'
      stop()
      state.problem = null
    }
  })
  const leave = () => { if (state.playing) keepPlace() }
  // Before the reading places send what waits (`reading-places.ts`), in the same phase.
  target.addEventListener('pagehide', leave, true)
  return () => {
    off?.()
    target.removeEventListener('pagehide', leave, true)
    stop()
  }
}
