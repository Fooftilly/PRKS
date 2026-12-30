import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
/** The server reads the same file (tests/test_video_sites.py). */
import known from '../../../tests/fixtures/video_sites.json'
import { isPlayerAddress, isVideoId, MAX_PROVIDER_ID_CHARS, readVideo, videoPage, videoPlayer, type Video } from './video-sites'

const videos = known.videos as Array<Video & (typeof known.videos)[number]>

describe('the video sites', () => {
  it.each(videos)('reads each address of $provider $id as the same video', ({ provider, id, page, player, addresses }) => {
    for (const address of [...addresses, page, player]) expect(readVideo(address), address).toEqual({ provider, id })
    expect(videoPage({ provider, id })).toBe(page)
    expect(videoPlayer({ provider, id })).toBe(player)
    expect(isPlayerAddress(player)).toBe(true)
    expect(isPlayerAddress(page)).toBe(false)
  })

  it.each(known.others)('names no video for %j', (address) => {
    expect(readVideo(address)).toBeNull()
  })

  it('starts the player only when it is asked to', () => {
    expect(videoPlayer({ provider: 'youtube', id: 'abc' }, true)).toBe('https://www.youtube.com/embed/abc?autoplay=1')
    expect(videoPlayer({ provider: 'vimeo', id: '1-abcdef' }, true)).toBe('https://player.vimeo.com/video/1?h=abcdef&autoplay=1')
  })

  it.each([
    ['youtube', 'abc', 'https://www.youtube.com/embed/abc?start=75&autoplay=1'],
    ['vimeo', '1', 'https://player.vimeo.com/video/1?autoplay=1#t=75s'],
    ['dailymotion', 'x1', 'https://geo.dailymotion.com/player.html?video=x1&startTime=75'],
    ['archive', 'talks', 'https://archive.org/embed/talks?playlist=1&autoplay=1&start=75'],
    ['ted', 'talk', 'https://embed.ted.com/talks/talk'],
  ] as const)('starts a video of %s at a second, where its player can', (provider, id, player) => {
    expect(videoPlayer({ provider, id }, true, 75.4)).toBe(player)
  })

  it('bounds an identifier and knows only its own sites', () => {
    expect(isVideoId('youtube', 'B'.repeat(MAX_PROVIDER_ID_CHARS))).toBe(true)
    expect(isVideoId('youtube', 'B'.repeat(MAX_PROVIDER_ID_CHARS + 1))).toBe(false)
    expect(isVideoId('vimeo', 'abc')).toBe(false)
    for (const provider of ['', 'other', 'toString', '__proto__', null]) expect(isVideoId(provider, 'abc')).toBe(false)
  })

  it('never lets an address choose the origin of the player', () => {
    const origins = ['https://www.youtube.com', 'https://player.vimeo.com', 'https://geo.dailymotion.com', 'https://embed.ted.com']
    const hosts = ['www.youtube.com', 'youtu.be', 'vimeo.com', 'dai.ly', 'www.ted.com', 'geo.dailymotion.com']
    fc.assert(fc.property(fc.constantFrom(...hosts), fc.string(), fc.string(), (host, path, query) => {
      const video = readVideo(`https://${host}/${path}?${query}`)
      if (video) expect(origins).toContain(new URL(videoPlayer(video)).origin)
    }))
  })
})
