/**
 * The video sites PRKS knows: which addresses name a video, and which video.
 *
 * A video is `provider` and `provider_id`, read from an address by this one
 * parser. `backend/domain/works/video_sites.py` holds the same rules for the
 * server, and `tests/fixtures/video_sites.json` checks both. The page and the
 * player are built from the identifier, never copied from an address or an
 * answer of a site. `frontend/js/video-sites.js` gives this module to the
 * classic scripts. An outside source with a player (`./sources`) is a
 * provider here too.
 */
import { isSourceId, MAX_SOURCE_ID_CHARS, readSource, sourceHost, sourceOf, sourcePage, sourcePlayer } from './sources'
import { SOURCES } from './generated/sources'

type SiteId = 'youtube' | 'vimeo' | 'dailymotion' | 'ted'
/** One of the four sites, or an outside source with a player. */
export type VideoProvider = string

export interface Video {
  readonly provider: VideoProvider
  readonly id: string
}

interface Address {
  readonly host: string
  readonly part: (index: number) => string
  readonly value: (name: string) => string
}

interface VideoSite {
  readonly name: string
  readonly hosts: readonly string[]
  /** The identifier an address of `hosts` names, or ''. */
  readonly read: (at: Address) => string
  readonly pattern: RegExp
  readonly page: (id: string) => string
  /** The only origin its player is loaded from. */
  readonly origin: string
  /** The player starts each video from the beginning. */
  readonly ignoresStart?: true
  /** `start`: whole seconds, 0 for the start. */
  readonly player: (id: string, autoplay: boolean, start: number) => string
}

export const MAX_PROVIDER_ID_CHARS = MAX_SOURCE_ID_CHARS
const VIMEO_CODE = /^[0-9a-f]{6,20}$/

const SITES: Readonly<Record<SiteId, VideoSite>> = {
  youtube: {
    name: 'YouTube',
    hosts: ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'],
    read: ({ host, part, value }) =>
      host === 'youtu.be' ? part(0) : value('v') || (['embed', 'shorts', 'live'].includes(part(0)) ? part(1) : ''),
    pattern: new RegExp(`^[A-Za-z0-9_-]{1,${MAX_PROVIDER_ID_CHARS}}$`),
    page: (id) => `https://www.youtube.com/watch?v=${id}`,
    origin: 'https://www.youtube.com',
    player: (id, autoplay, start) => `/embed/${id}${query({ start, autoplay })}`,
  },
  vimeo: {
    name: 'Vimeo',
    hosts: ['vimeo.com', 'www.vimeo.com', 'player.vimeo.com'],
    // `<number>`, or `<number>-<code>`: an unlisted video plays only with its second code.
    read: ({ host, part, value }) => {
      let code = value('h')
      let number: string
      if (host === 'player.vimeo.com') number = part(0) === 'video' ? part(1) : ''
      else if (['album', 'showcase', 'groups'].includes(part(0)) && ['video', 'videos'].includes(part(2))) number = part(3)
      else if (part(0) === 'channels') number = part(2)
      else {
        number = part(0)
        code ||= part(1)
      }
      return VIMEO_CODE.test(code) ? `${number}-${code}` : number
    },
    pattern: /^[0-9]{1,20}(?:-[0-9a-f]{6,20})?$/,
    page: (id) => `https://vimeo.com/${id.replace('-', '/')}`,
    origin: 'https://player.vimeo.com',
    player: (id, autoplay, start) => {
      const [number, h] = id.split('-')
      return `/video/${number}${query({ h, autoplay })}${start ? `#t=${start}s` : ''}`
    },
  },
  dailymotion: {
    name: 'Dailymotion',
    hosts: ['dailymotion.com', 'www.dailymotion.com', 'geo.dailymotion.com', 'dai.ly'],
    read: ({ host, part, value }) => {
      const start = part(0) === 'embed' ? 1 : 0
      const named = host === 'dai.ly'
        ? part(0)
        : host === 'geo.dailymotion.com'
          ? (part(0).startsWith('player') ? value('video') : '')
          : part(start) === 'video' ? part(start + 1) : ''
      return named.split('_')[0]!
    },
    pattern: /^[A-Za-z0-9]{1,40}$/,
    page: (id) => `https://www.dailymotion.com/video/${id}`,
    origin: 'https://geo.dailymotion.com',
    player: (id, _autoplay, startTime) => `/player.html${query({ video: id, startTime })}`,
  },
  ted: {
    name: 'TED',
    hosts: ['ted.com', 'www.ted.com', 'embed.ted.com'],
    read: ({ part }) => (part(0) === 'talks' ? part(part(1) === 'lang' ? 3 : 1).toLowerCase() : ''),
    pattern: /^[a-z0-9_-]{1,200}$/,
    page: (id) => `https://www.ted.com/talks/${id}`,
    origin: 'https://embed.ted.com',
    ignoresStart: true,
    player: (id) => `/talks/${id}`,
  },
}

/** The parts that say something, as a query. */
function query(parts: Readonly<Record<string, string | number | boolean | undefined>>): string {
  const said = Object.entries(parts).filter(([, value]) => value).map(([key, value]) => [key, value === true ? '1' : String(value)])
  return said.length ? `?${new URLSearchParams(said)}` : ''
}

const siteOf = (provider: unknown): VideoSite | undefined =>
  typeof provider === 'string' && Object.hasOwn(SITES, provider) ? SITES[provider as SiteId] : undefined

const playable = (provider: unknown) => {
  const source = sourceOf(provider)
  return source?.player ? source : undefined
}

/** Whether `id` is an identifier of a video on the site `provider`. */
export function isVideoId(provider: unknown, id: unknown): boolean {
  if (typeof id !== 'string') return false
  const source = playable(provider)
  return source ? isSourceId(source, id) : !!siteOf(provider)?.pattern.test(id)
}

/** The video an http(s) address names, or null. Hosts are compared whole: `notyoutube.com` is another site. */
export function readVideo(address: unknown): Video | null {
  const item = readSource(address)
  if (item) return item.source.player ? { provider: item.source.id, id: item.id } : null
  let url: URL
  try {
    url = new URL(String(address ?? '').trim())
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const parts = url.pathname.split('/').filter(Boolean)
  const at: Address = {
    host: url.hostname,
    part: (index) => (parts[index] ?? '').trim(),
    value: (name) => (url.searchParams.get(name) ?? '').trim(),
  }
  for (const [provider, site] of Object.entries(SITES)) {
    if (!site.hosts.includes(at.host)) continue
    const id = site.read(at)
    return isVideoId(provider, id) ? { provider, id } : null
  }
  return null
}

/** The name of a site, as it writes it itself. */
export const videoSiteName = (provider: VideoProvider): string => (playable(provider) ?? siteOf(provider)!).name

/** The name inside a sentence. */
export const videoSiteInText = (provider: VideoProvider): string => playable(provider)?.nameInText ?? videoSiteName(provider)

/** Whether the player of a site can start a video at a time. */
export const videoTakesStart = (provider: VideoProvider): boolean => {
  const source = playable(provider)
  return source ? !!source.player!.start : !siteOf(provider)!.ignoresStart
}

/** Whether what the site plays can be a book, which keeps its document type. */
export const videoKeepsDocType = (provider: VideoProvider): boolean => !!playable(provider)?.keepsDocType

export const VIDEO_PROVIDERS: readonly VideoProvider[] = [...Object.keys(SITES), ...SOURCES.filter(({ player }) => player).map(({ id }) => id)]

/** The only host the players of a site load from. */
export const videoPlayerHost = (provider: VideoProvider): string =>
  new URL(playable(provider)?.player!.address.replace('{id}', '') ?? siteOf(provider)!.origin).host.replace(/^www\./, '')

/** The host people know a site by. */
export const videoSiteHost = (provider: VideoProvider): string => {
  const source = playable(provider)
  return source ? sourceHost(source) : new URL(siteOf(provider)!.page('')).host.replace(/^www\./, '')
}

export const videoPage = ({ provider, id }: Video): string => {
  const source = playable(provider)
  return source ? sourcePage(source, id) : siteOf(provider)!.page(id)
}

/** The address of the player, for an iframe. */
export function videoPlayer({ provider, id }: Video, autoplay = false, start = 0): string {
  const source = playable(provider)
  const seconds = Math.floor(start)
  if (source) return sourcePlayer({ source, id }, autoplay, seconds)
  const site = siteOf(provider)!
  return site.origin + site.player(id, autoplay, seconds)
}

/** Whether an address is a player without the page around it. */
export function isPlayerAddress(address: string): boolean {
  const url = new URL(address)
  return url.pathname.startsWith('/embed/') ||
    SOURCES.some(({ player }) => player && url.href.startsWith(player.address.split('{id}', 1)[0]!)) ||
    Object.values(SITES).some(({ origin, page }) => origin === url.origin && origin !== new URL(page('')).origin)
}
