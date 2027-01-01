import { describe, expect, it, vi } from 'vitest'
/** The server reads the same file (tests/test_sources.py). */
import known from '../../../tests/fixtures/sources.json'
import { SOURCES } from './generated/sources'
import { itemOf, isSourceId, MAX_SOURCE_ID_CHARS, readSource, readWrittenSource, sourceHost, sourceOf, sourcePage, sourcePlayer } from './sources'
import { isPlayerAddress, readVideo, videoKeepsDocType, videoPage, videoPlayer, videoSiteHost, videoSiteInText, videoTakesStart } from './video-sites'

/** The second one has everything that the first adapter does not. */
const LANTERN = vi.hoisted(() => ({
  id: 'lantern', name: 'Lantern Library', nameInText: 'Lantern Library', hosts: ['lantern.example'],
  addresses: [{ path: 'read', id: '{query}', query: 'book' }, { path: 'b/([^/]+)', id: '{1}', query: '' }],
  written: [], pattern: '[a-z]{3,20}', page: 'https://lantern.example/b/{id}', otherPages: [], saving: 'none', hasParts: false, keepsDocType: false,
  player: { address: 'https://view.lantern.example/{id}', whole: '', autoplay: '', start: '' },
}))
const VAULT = vi.hoisted(() => ({
  id: 'vault', name: 'Paper Vault', nameInText: 'Paper Vault', hosts: ['vault.example'], addresses: [{ path: 'id/(.+)', id: '{1}', query: '' }],
  written: [], pattern: '[a-z]+/[0-9]+', page: 'https://vault.example/id/{id}', otherPages: [], saving: 'by_hand', hasParts: false, keepsDocType: false, player: null,
}))
vi.mock('./generated/sources', async (original) => ({
  SOURCES: [...(await original<typeof import('./generated/sources')>()).SOURCES, LANTERN, VAULT],
}))

describe('the outside sources', () => {
  it.each(known.items)('reads each address of $source $id as the same item', ({ source, id, page, player, addresses }) => {
    for (const address of [...addresses, page, ...(player ? [player] : [])]) expect(readSource(address), address).toEqual({ source: sourceOf(source), id })
    expect(sourcePage(sourceOf(source)!, id)).toBe(page)
    if (player) expect([videoPlayer({ provider: source, id }), isPlayerAddress(player)]).toEqual([player, true])
    expect([isPlayerAddress(page), !!readVideo(page)]).toEqual([false, !!player])
  })

  it('reads what people write in place of an address', () => {
    for (const { source, id, written = [] } of known.items) {
      for (const text of written) expect(readWrittenSource(text), text).toEqual({ source: sourceOf(source), id })
    }
    for (const text of [...known.not_written, ...known.others]) expect(readWrittenSource(text), text).toBeNull()
  })

  it.each(known.others)('names no item for %j', (address) => {
    expect(readSource(address)).toBeNull()
  })

  it('needs only the rules of a source to read, write and play it', () => {
    for (const address of ['https://lantern.example/read?book=moth', 'http://LANTERN.example/b/moth/?x=1']) {
      expect(readVideo(address)).toEqual({ provider: 'lantern', id: 'moth' })
    }
    for (const address of ['https://lantern.example/read', 'https://lantern.example/b/Moth', 'https://not-lantern.example/b/moth']) {
      expect(readSource(address)).toBeNull()
    }
    expect(videoPage({ provider: 'lantern', id: 'moth' })).toBe('https://lantern.example/b/moth')
    expect(videoPlayer({ provider: 'lantern', id: 'moth' }, true, 9)).toBe('https://view.lantern.example/moth')
    expect([videoTakesStart('lantern'), videoKeepsDocType('lantern'), videoSiteHost('lantern')]).toEqual([false, false, 'lantern.example'])
    expect(isPlayerAddress('https://view.lantern.example/moth')).toBe(true)
    expect(videoSiteInText('archive')).toBe('the Internet Archive')
  })

  it('names the host of the page that an identifier has', () => {
    const volumes = sourceOf('hathitrust')!
    expect([sourceHost(volumes), sourceHost(volumes, sourcePage(volumes, '001509778'))]).toEqual(['babel.hathitrust.org', 'catalog.hathitrust.org'])
  })

  it('knows an item that nothing can play', () => {
    const item = readSource('https://vault.example/id/abc/12')!
    expect(itemOf(item)).toBe('abc/12')
    expect(readVideo('https://vault.example/id/abc/12')).toBeNull()
  })

  it('tells the player what is wanted of a whole item and of one part', () => {
    const source = sourceOf('archive')!
    expect(sourcePlayer({ source, id: 'talks' }, true, 75)).toBe('https://archive.org/embed/talks?playlist=1&autoplay=1&start=75')
    expect(sourcePlayer({ source, id: 'talks/a.mp3' }, false, 0)).toBe('https://archive.org/embed/talks/a.mp3')
    expect(itemOf({ source, id: 'talks/a.mp3' })).toBe('talks')
  })

  it('bounds an identifier', () => {
    const long = `a/${'b'.repeat(MAX_SOURCE_ID_CHARS - 2)}`
    expect(isSourceId(sourceOf('archive')!, long)).toBe(true)
    expect(isSourceId(sourceOf('archive')!, `${long}b`)).toBe(false)
  })

  it('has no host twice', () => {
    const hosts = SOURCES.flatMap((source) => source.hosts)
    expect(new Set(hosts).size).toBe(hosts.length)
  })
})
