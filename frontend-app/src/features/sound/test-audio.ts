import { vi } from 'vitest'

/** Stands in for the browser's audio element: it plays when it is told to, and tells its length on `load`. */
export class FakeAudio extends EventTarget {
  /** The one that was made or played last. */
  static last: FakeAudio
  preload = ''
  duration = Number.NaN
  readyState = 0
  playbackRate = 1
  paused = true
  error: { code: number } | null = null
  currentTime = 0
  private file = ''
  onloadedmetadata: (() => void) | null = null
  onerror: (() => void) | null = null

  constructor() {
    super()
    FakeAudio.last = this
  }
  get src(): string { return this.file }
  /** Another file is not known yet. */
  set src(file: string) {
    Object.assign(this, { file, readyState: 0, duration: Number.NaN })
  }
  tell(name: string): void { this.dispatchEvent(new Event(name)) }
  load(): void { this.error = null }
  removeAttribute(): void { this.src = '' }
  async play(): Promise<void> {
    FakeAudio.last = this
    if (this.error) throw new DOMException('', 'NotSupportedError')
    this.paused = false
    this.tell('playing')
  }
  pause(): void {
    if (this.paused) return
    this.paused = true
    this.tell('pause')
  }
  /** The browser knows the file now. */
  know(length: number): void {
    this.duration = length
    this.readyState = 1
    this.tell('loadedmetadata')
  }
  reach(time: number): void {
    this.currentTime = time
    this.tell('timeupdate')
  }
}

export function useFakeAudio(): void {
  vi.stubGlobal('Audio', FakeAudio)
  vi.stubGlobal('MediaError', { MEDIA_ERR_NETWORK: 2 })
}
