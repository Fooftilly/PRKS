/**
 * The video sites PRKS knows: which addresses name a video, and which video.
 *
 * A video is `provider` and `provider_id`, read from an address by this one
 * parser. `backend/domain/works/video_sites.py` holds the same rules for the
 * server, and `tests/fixtures/video_sites.json` checks both. The page and the
 * player are built from the identifier, never copied from an address or an
 * answer of a site. `frontend/js/video-sites.js` gives this module to the
 * classic scripts.
 */

export type VideoProvider = 'youtube' | 'vimeo' | 'dailymotion' | 'ted' | 'archive'

export interface Video {
  readonly provider: VideoProvider
  readonly id: string
}

interface Address {
  readonly host: string
  readonly parts: readonly string[]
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

export const MAX_PROVIDER_ID_CHARS = 512
const VIMEO_CODE = /^[0-9a-f]{6,20}$/

const SITES: Readonly<Record<VideoProvider, VideoSite>> = {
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
  // Also books and sound. `internet_archive.py` reads its records.
  archive: {
    name: 'Internet Archive',
    hosts: ['archive.org', 'www.archive.org'],
    // `<item>`, or `<item>/<file>` for one recording of several.
    read: ({ parts, part }) => {
      if (!['details', 'embed', 'download', 'stream'].includes(part(0))) return ''
      const names = parts.slice(2).map(name)
      // `/details/<item>/page/n5` is a place in a book, and a download names a file, not a recording to play.
      if (!names.length || names[0] === 'page' || ['download', 'stream'].includes(part(0))) return part(1)
      return names.every(Boolean) ? [part(1), ...names].join('/') : ''
    },
    pattern: new RegExp(`^(?=.{1,${MAX_PROVIDER_ID_CHARS}}$)(?!.*/\\.{1,2}(?:/|$))[A-Za-z0-9][A-Za-z0-9._-]{0,99}(?:/(?:[A-Za-z0-9._~-]|%[0-9A-F]{2})+)*$`),
    page: (id) => `https://archive.org/details/${id}`,
    origin: 'https://archive.org',
    player: (id, autoplay, start) => `/embed/${id}${query({ playlist: !id.includes('/'), autoplay, start })}`,
  },
}

/** One part of a path in the one spelling both parsers use, or ''. */
function name(part: string): string {
  try {
    return encodeURIComponent(decodeURIComponent(part)).replace(/[!'()*]/g, (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`)
  } catch {
    return ''
  }
}

/** The parts that say something, as a query. */
function query(parts: Readonly<Record<string, string | number | boolean | undefined>>): string {
  const said = Object.entries(parts).filter(([, value]) => value).map(([key, value]) => [key, value === true ? '1' : String(value)])
  return said.length ? `?${new URLSearchParams(said)}` : ''
}

const siteOf = (provider: unknown): VideoSite | undefined =>
  typeof provider === 'string' && Object.hasOwn(SITES, provider) ? SITES[provider as VideoProvider] : undefined

/** Whether `id` is an identifier of a video on the site `provider`. */
export function isVideoId(provider: unknown, id: unknown): boolean {
  return typeof id === 'string' && !!siteOf(provider)?.pattern.test(id)
}

/** The video an http(s) address names, or null. Hosts are compared whole: `notyoutube.com` is another site. */
export function readVideo(address: unknown): Video | null {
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
    parts,
    part: (index) => (parts[index] ?? '').trim(),
    value: (name) => (url.searchParams.get(name) ?? '').trim(),
  }
  for (const provider of Object.keys(SITES) as VideoProvider[]) {
    if (!SITES[provider].hosts.includes(at.host)) continue
    const id = SITES[provider].read(at)
    return isVideoId(provider, id) ? { provider, id } : null
  }
  return null
}

/** The name of a site, as it writes it itself. */
export const videoSiteName = (provider: VideoProvider): string => SITES[provider].name

/** Whether the player of a site can start a video at a time. */
export const videoTakesStart = (provider: VideoProvider): boolean => !SITES[provider].ignoresStart

/** The host people know a site by. */
export const videoSiteHost = (provider: VideoProvider): string => new URL(SITES[provider].page('')).host.replace(/^www\./, '')

export const videoPage = ({ provider, id }: Video): string => SITES[provider].page(id)

/** The address of the player, for an iframe. */
export const videoPlayer = ({ provider, id }: Video, autoplay = false, start = 0): string =>
  SITES[provider].origin + SITES[provider].player(id, autoplay, Math.floor(start))

/** Whether an address is a player without the page around it. */
export function isPlayerAddress(address: string): boolean {
  const url = new URL(address)
  return url.pathname.startsWith('/embed/') ||
    Object.values(SITES).some(({ origin, page }) => origin === url.origin && origin !== new URL(page('')).origin)
}
