import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { readOnly } from '../library-role/role'
import type { SourcePlace } from '../places/place'
import { play, player, stop } from '../sound/player'
import { soundOfWork } from '../sound/recordings'
import { frameOf } from './frame'
import { browserPlays } from './plays'
import { subtitlesOf } from './subtitles'
import WorkVideoFilePane from './WorkVideoFilePane.vue'

enableAutoUnmount(afterEach)

const proto = HTMLMediaElement.prototype
let width = 640
let there = true
let number = 0

class Track {
  mode = 'disabled'
  cues: { startTime: number; endTime: number; text: string }[] = []
  constructor(readonly label: string, readonly language: string) {}
  addCue(cue: { startTime: number; endTime: number; text: string }) { this.cues.push(cue) }
  removeCue(cue: unknown) { this.cues = this.cues.filter((one) => one !== cue) }
}
let tracks: Track[] = []

beforeEach(() => {
  width = 640
  there = true
  tracks = []
  readOnly.value = false
  vi.spyOn(proto, 'load').mockImplementation(() => {})
  vi.spyOn(proto, 'pause').mockImplementation(function (this: HTMLMediaElement) { this.dispatchEvent(new Event('pause')) })
  vi.spyOn(proto, 'play').mockImplementation(async function (this: HTMLMediaElement) { this.dispatchEvent(new Event('playing')) })
  vi.spyOn(proto, 'duration', 'get').mockReturnValue(120)
  vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockImplementation(() => width)
  proto.addTextTrack = ((_kind: string, label: string, language: string) => {
    const track = new Track(label, language)
    tracks.push(track)
    return track
  }) as unknown as typeof proto.addTextTrack
  vi.stubGlobal('VTTCue', class { constructor(readonly startTime: number, readonly endTime: number, readonly text: string) {} })
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit = {}) => {
    if (init.method === 'HEAD' || new Headers(init.headers).has('Range')) return new Response(there ? 'x' : null, { status: there ? 206 : 503 })
    return new Response('{}', { headers: { 'Content-Type': 'application/json' } })
  })
})
afterEach(() => {
  stop()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function show(over: Record<string, unknown> = {}, place: SourcePlace | null = null) {
  const id = `AS-V${++number}`
  const sound = soundOfWork({ id: 'W-1', recording: {
    url: `/api/assets/${id}/content?v=1`, format: 'mp4', content_type: 'video/mp4', byte_size: 612 * 1024 ** 2,
    duration_ms: 120_000, bars: null, marks: [], transcripts: [], changed: 0, left_out: false, cover: '', ...over,
  } })!
  return mount(WorkVideoFilePane, { attachTo: document.body, props: { workId: 'W-1', title: 'Lecture', sound, dated: '', permission: '', place } })
}
const known = (wrapper: ReturnType<typeof show>) => wrapper.get('video').trigger('loadedmetadata')

it('plays with its own controls and with the keys', async () => {
  const wrapper = show()
  await known(wrapper)
  expect(wrapper.text()).toContain('2:00 · MP4 · 612 MB')
  expect(wrapper.get('video').attributes('controls')).toBeUndefined()
  const video = wrapper.get<HTMLVideoElement>('video')
  await video.trigger('keydown', { key: 'ArrowRight' })
  expect(video.element.currentTime).toBe(5)
  expect(wrapper.get('[data-sound-insert]').text()).toBe('Insert time 0:05')
  await video.trigger('keydown', { key: ' ' })
  await flushPromises()
  expect(wrapper.get('[data-sound-play]').attributes('aria-label')).toBe('Pause')
  // A focused button keeps its own Space.
  await wrapper.get('[data-sound-play]').trigger('keydown', { key: ' ' })
  expect(proto.pause).not.toHaveBeenCalled()
})

it('keeps the time that was chosen before Play', async () => {
  const save = vi.fn()
  vi.stubGlobal('prksReadingPlaces', { open: () => null, save })
  const wrapper = show()
  await known(wrapper)
  await wrapper.get('video').trigger('keydown', { key: 'ArrowRight' })
  expect(save).toHaveBeenCalledWith(wrapper.props().sound.assetId, { page: 6 }, expect.any(Number))
})

it('puts the time of the picture in the notes, also when the video goes on meanwhile', async () => {
  const insert = vi.fn()
  vi.stubGlobal('prksInsertPictureInNotes', insert)
  vi.spyOn(proto, 'readyState', 'get').mockReturnValue(4)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as never)
  let done!: BlobCallback
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((run) => { done = run })
  const wrapper = show()
  await known(wrapper)
  const { element } = wrapper.get<HTMLVideoElement>('video')
  element.currentTime = 10.4
  await wrapper.get('[data-video-picture]').trigger('click')
  element.currentTime = 20
  done(new Blob(['x'], { type: 'image/jpeg' }))
  await flushPromises()
  const [, , picture, at] = insert.mock.calls[0]!
  expect([(picture as File).name, at]).toEqual(['0:10.jpg', 10])
})

it('draws a large picture in a canvas that every browser has', async () => {
  vi.spyOn(proto, 'readyState', 'get').mockReturnValue(4)
  width = 7680
  const drawImage = vi.fn()
  const pen = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as never)
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((run) => run(new Blob(['x'], { type: 'image/jpeg' })))
  const video = Object.defineProperty(document.createElement('video'), 'videoHeight', { value: 4320 })
  await expect(frameOf(video)).resolves.toMatchObject({ at: 0 })
  const [, , , wide, high] = drawImage.mock.calls[0]!
  expect(wide * high).toBeLessThanOrEqual(16_777_216)
  expect(wide / high).toBeCloseTo(16 / 9, 2)
  pen.mockReturnValue(null)
  await expect(frameOf(video)).resolves.toBeNull()
})

it('leaves another recording where it plays when a link names a time after the end of a video that is not here', async () => {
  play({ workId: 'W-2', assetId: 'AS-other', title: 'Talk', url: '/talk.mp3' }, 30)
  await flushPromises()
  const at = player.time
  show({ left_out: true }, { kind: 'time', from: 500 })
  await flushPromises()
  expect(at).toBe(30)
  expect([player.sound?.assetId, player.time]).toEqual(['AS-other', at])
})

it('names a way out when the browser cannot play the file', async () => {
  const wrapper = show({ format: 'mkv' })
  await wrapper.get('video').trigger('error')
  await flushPromises()
  const problem = wrapper.get('[data-video-problem]')
  expect(problem.text()).toContain('cannot play this MKV file')
  expect(problem.text()).toContain('MP4 with H.264')
  expect(problem.get('a').attributes('href')).toContain('/content')
  expect(wrapper.get('[data-video-picture]').attributes('disabled')).toBeDefined()
})

it('says when only the connection is missing', async () => {
  there = false
  const wrapper = show()
  await wrapper.get('video').trigger('error')
  await flushPromises()
  expect(wrapper.get('[data-video-problem]').text()).toContain('Check the connection')
})

it('says when the browser plays only the sound', async () => {
  width = 0
  const wrapper = show()
  await known(wrapper)
  expect(wrapper.get('[data-video-problem]').text()).toContain('only the sound')
})

it('keeps the entry of a video that the backup left out', () => {
  const wrapper = show({ left_out: true })
  expect(wrapper.get('[data-sound-left-out]').text()).toContain('The video is not on this server')
  expect(wrapper.find('video').exists()).toBe(false)
})

it('shows the subtitles as plain text, each until the next one', () => {
  const words = subtitlesOf(document.createElement('video'))
  words.show(true)
  words.put({ id: 'TR-1', name: 'a.sr.srt', revision: 1, cues: [
    { at_ms: 1000, end_ms: null, text: '<i>One</i> & two' },
    { at_ms: null, end_ms: null, text: 'No time' },
    { at_ms: 4000, end_ms: 4000, text: 'Nothing' },
    { at_ms: 6000, end_ms: null, text: 'Last' },
  ] }, 'sr')
  expect(tracks[0]).toMatchObject({ mode: 'showing', language: 'sr', cues: [
    { startTime: 1, endTime: 4, text: '&lt;i>One&lt;/i> &amp; two' }, { startTime: 6, endTime: 11, text: 'Last' },
  ] })
  words.put(null, '')
  expect(tracks[0]).toMatchObject({ mode: 'disabled', cues: [] })
})

it.each([
  ['video/mp4', 640, true, 'yes'], ['video/quicktime', 640, true, 'here'], ['video/x-matroska', 0, true, 'sound'], ['video/mp4', 640, false, 'no'],
])('tells how this browser plays %s (%i wide, %s)', async (type, wide, plays, answer) => {
  width = wide
  URL.createObjectURL = () => 'blob:x'
  URL.revokeObjectURL = vi.fn()
  vi.spyOn(proto, 'src', 'set').mockImplementation(function (this: HTMLMediaElement) {
    queueMicrotask(() => this.dispatchEvent(new Event(plays ? 'loadedmetadata' : 'error')))
  })
  await expect(browserPlays(new File(['x'], 'a', { type }))).resolves.toBe(answer)
  expect(URL.revokeObjectURL).toHaveBeenCalled()
})

it('does not wait for ever for a browser that says nothing', async () => {
  vi.useFakeTimers()
  URL.createObjectURL = () => 'blob:x'
  URL.revokeObjectURL = vi.fn()
  vi.spyOn(proto, 'src', 'set').mockImplementation(() => {})
  const answer = browserPlays(new File(['x'], 'a', { type: 'video/mp4' }))
  await vi.advanceTimersByTimeAsync(10_000)
  vi.useRealTimers()
  await expect(answer).resolves.toBe('unknown')
})
