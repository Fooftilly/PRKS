/**
 * What the player pane and the header may show for a Work's video.
 *
 * Identity comes from the effective Work (`provider`, `provider_id`,
 * `source_url`). A present `provider_id` short-circuits the URL: an identifier
 * that is not well-formed does not fall through to a different video.
 */
import {
  isPlayerAddress, isVideoId, readVideo, videoKeepsDocType, videoPage, videoPlayer, videoSiteHost, videoSiteInText, videoSiteName, videoTakesStart,
  type Video, type VideoProvider,
} from '../../domain/video-sites'
import { siteFrame, siteVideo } from '../../domain/player-sites'
import type { PlayerSites } from '../../api/player-sites'
import { t } from '../../i18n'

export const VIDEO_IFRAME_ALLOW =
  'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share'

export const VIDEO_IFRAME_TITLE = (): string => t('work.surface.videoPlayer')

/**
 * PRKS sends `Referrer-Policy: no-referrer` (#1305), but an embedded player
 * needs to know the embedding site. The frame sends the PRKS origin only,
 * never the page URL.
 */
export const VIDEO_IFRAME_REFERRER_POLICY = 'strict-origin-when-cross-origin'

export interface WorkVideoSource {
  readonly provider: string
  readonly providerId: string
  readonly sourceUrl: string
  /** The address of the picture that stands in for the player. */
  readonly picture?: string
}

/** A player and what is said about it. */
export interface WorkPlayer {
  /** What `allowPlayer` knows the site by. For an added site, another host of its player is another choice. */
  readonly site: string
  /** Inside a sentence. */
  readonly name: string
  readonly host: string
  /** The page of the video, '' for an added site. */
  readonly page: string
  /** What the site shows can be a book, which a person opens. */
  readonly opens: boolean
  /** The player can start at a time. */
  readonly takesStart: boolean
  /** Names this video among all others. */
  readonly key: string
  /** `start`: the second to play from, where the site can. */
  readonly src: (autoplay: boolean, start?: number) => string
}

export type WorkVideoPresentation =
  | { readonly state: 'embed'; readonly player: WorkPlayer }
  /** `off` is the name of a site that the Library switched off. */
  | { readonly state: 'link'; readonly href: string; readonly off?: string }
  | { readonly state: 'unavailable' }

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** Source fields the shell may hand the player. Non-strings are blank. */
export function workVideoSourceFromWork(
  work: Record<string, unknown> | null | undefined,
): WorkVideoSource {
  const picture = asText(work?.thumb_url)
  return {
    provider: asText(work?.provider),
    providerId: asText(work?.provider_id),
    sourceUrl: asText(work?.source_url),
    ...(picture ? { picture } : {}),
  }
}

/** The video a source names. A blank provider with an id means YouTube. */
function videoOf(source: WorkVideoSource): Video | null {
  const provider = asText(source.provider)
  const id = asText(source.providerId)
  if (id) return isVideoId(provider || 'youtube', id) ? { provider: (provider || 'youtube') as VideoProvider, id } : null
  const named = readVideo(asText(source.sourceUrl))
  return named && (!provider || provider === named.provider) ? named : null
}

/** http(s) only. `javascript:`, `data:`, and other schemes are not links. */
function safeLink(raw: string): string {
  const text = raw.trim()
  if (!text || /[\u0000-\u001F\u007F]/.test(text)) return ''
  let parsed: URL
  try {
    parsed = new URL(text)
  } catch {
    return ''
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
  return parsed.href
}

/** The player of a video on a site that the Library's Owner added, or null. It is named by the host that sees the visit. */
export function addedPlayer(address: string, sites: PlayerSites | null): WorkPlayer | null {
  const found = sites && siteVideo(address, sites.added)
  if (!found) return null
  const { site, video } = found
  return { site: `${site.id} ${site.playerHost}`, name: site.playerHost, host: site.playerHost, page: '', opens: false, takesStart: false, key: `${site.id} ${site.playerHost} ${video}`, src: (autoplay) => siteFrame(found, autoplay) }
}

/** A file without a PDF plays when its address is a video of a site that the Owner added. */
export const playerOfPage = (kind: string, webPage: string, sites: PlayerSites | null): WorkPlayer | null =>
  kind === 'empty' && webPage ? addedPlayer(webPage, sites) : null

/** The video to play; else an external http(s) link, or nothing. */
export function resolveWorkVideoEmbed(source: WorkVideoSource, sites: PlayerSites | null = null): WorkVideoPresentation {
  const video = videoOf(source)
  if (video && sites?.off.includes(video.provider)) {
    return { state: 'link', href: originalPage(source)!.href, off: videoSiteName(video.provider) }
  }
  if (video) {
    return { state: 'embed', player: {
      site: video.provider, name: videoSiteInText(video.provider), host: videoSiteHost(video.provider), page: videoPage(video),
      opens: videoKeepsDocType(video.provider), takesStart: videoTakesStart(video.provider),
      key: `${video.provider} ${video.id}`, src: (autoplay, start) => videoPlayer(video, autoplay, start),
    } }
  }
  const href = safeLink(asText(source.sourceUrl))
  const added = addedPlayer(href, sites)
  if (added) return { state: 'embed', player: added }
  if (href) return { state: 'link', href }
  return { state: 'unavailable' }
}

/** The page of the video on its site: the stored address when it names this video, as it can hold a start time. */
export function originalPage(source: WorkVideoSource): { provider: VideoProvider; href: string } | null {
  const video = videoOf(source)
  if (!video) return null
  const stored = asText(source.sourceUrl)
  const named = readVideo(stored)
  const url = named?.provider === video.provider && named.id === video.id ? safeLink(stored) : ''
  const usable = url && !/\/\/[^/]*@/.test(url) && !isPlayerAddress(url)
  return { provider: video.provider, href: usable ? url : videoPage(video) }
}
