/**
 * The video sites a Library's Owner added (#2367): which addresses are videos
 * that play in PRKS. The server learns a site's `pageForms`
 * (`backend/domain/works/player_sites.py`); an address is read here each time
 * it is shown, so removing a site turns its videos into links.
 */

export interface AddedSite {
  readonly id: string
  readonly host: string
  readonly playerHost: string
  readonly pageForms: readonly string[]
  readonly peertube: boolean
  readonly ownNetwork: boolean
  readonly enabled: boolean
}

export interface SiteVideo {
  readonly site: AddedSite
  /** The name of the video on its site. */
  readonly video: string
}

const VIDEO = /^(?!\.{1,2}$)[A-Za-z0-9_.~-]{1,200}$/
const partsOf = (path: string): string[] => path.split('/').filter(Boolean)

/** The video an address names by a form such as `/w/{id}` or `/view?m={id}`; `*` is any one part, or ''. */
function videoAt(url: URL, form: string): string {
  const [path = '', query] = form.split('?')
  const parts = partsOf(url.pathname)
  const wanted = partsOf(path)
  if (parts.length !== wanted.length) return ''
  let video = query ? url.searchParams.getAll(query.split('=')[0]!).find(Boolean) ?? '' : ''
  for (const [index, part] of wanted.entries()) {
    if (part === '{id}') video = parts[index]!
    else if (part !== '*' && part !== parts[index]) return ''
  }
  return VIDEO.test(video) ? video : ''
}

/** The video of an added site that is switched on, or null for an address that only opens in a new tab. */
export function siteVideo(address: string, sites: readonly AddedSite[]): SiteVideo | null {
  let url: URL
  try {
    url = new URL(address.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  const host = url.host.replace(/^www\./, '')
  for (const site of sites) {
    if (!site.enabled || site.host !== host) continue
    for (const form of site.pageForms) {
      const video = videoAt(url, form)
      if (video) return { site, video }
    }
  }
  return null
}

/** The page of PRKS that holds the player, for an iframe. */
export const siteFrame = ({ site, video }: SiteVideo, autoplay = false): string =>
  `/api/player-sites/${site.id}/frame?${new URLSearchParams({ video, ...(autoplay ? { autoplay: '1' } : {}) }).toString()}`
