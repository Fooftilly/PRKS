import { describe, expect, it } from 'vitest'
import { siteFrame, siteVideo, type AddedSite } from './player-sites'

const site = (...pageForms: string[]): AddedSite =>
  ({ id: 'site-1', host: 'm.example', playerHost: 'm.example', pageForms, peertube: false, ownNetwork: false, enabled: true })

describe('siteVideo', () => {
  it.each([
    ['https://m.example/w/abc', '/w/{id}', 'abc'],
    ['https://www.m.example/w/abc/?start=9#x', '/w/{id}', 'abc'],
    ['http://m.example/w/abc', '/w/{id}', 'abc'],
    ['https://m.example/media/Any+title/1_ab', '/media/*/{id}', '1_ab'],
    ['https://m.example/view?t=2&m=Xy-9', '/view?m={id}', 'Xy-9'],
    ['https://m.example/about', '/w/{id}', null],
    ['https://m.example/w/abc/more', '/w/{id}', null],
    ['https://m.example/other/title/1_ab', '/media/*/{id}', null],
    ['https://m.example/view', '/view?m={id}', null],
    ['https://m.example/view?m=a%2Fb', '/view?m={id}', null],
    ['https://m.example/w/a%22b', '/w/{id}', null],
    ['https://m.example:8443/w/abc', '/w/{id}', null],
    ['https://evil-m.example/w/abc', '/w/{id}', null],
    ['https://m.example.org/w/abc', '/w/{id}', null],
    ['javascript:alert(1)', '/{id}', null],
    ['', '/{id}', null],
  ])('%s by %s', (address, form, video) => {
    expect(siteVideo(address, [site(form)])?.video ?? null).toBe(video)
  })

  it('reads a second form, and passes over a site that is switched off', () => {
    const peertube = site('/w/{id}', '/videos/watch/{id}')
    expect(siteVideo('https://m.example/videos/watch/abc', [{ ...peertube, enabled: false }])).toBeNull()
    const found = siteVideo('https://m.example/videos/watch/abc', [{ ...peertube, enabled: false }, { ...peertube, id: 'site-2' }])!
    expect(siteFrame(found)).toBe('/api/player-sites/site-2/frame?video=abc')
  })
})
