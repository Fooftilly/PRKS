import { workCardSourceKind, type PrksWorkCardWork } from '../../components/work-card'
import { watch } from 'vue'
import { siteVideo } from '../../domain/player-sites'
import { playerSites, readPlayerSites } from './sites'

/** Whether the address is a video of a site that the Library's Owner added, as far as this page has read the sites. */
export const isAddedVideo = (address: unknown): boolean =>
  typeof address === 'string' && !!siteVideo(address, playerSites.value?.added ?? [])

/** Whether a Playlist takes the file: a video of a known site, or an entry that plays on an added one. */
export function isVideoWork(work: PrksWorkCardWork | null | undefined): boolean {
  const kind = workCardSourceKind(work)
  return kind === 'video' || (!kind && isAddedVideo(work?.source_url))
}

/** The sites, for a question of `isVideoWork`. Without an answer, only the known sites count. */
export const sitesRead = (): Promise<void> => readPlayerSites().catch(() => {})

/** Calls `show` now and after each read of the sites, as long as `element` is on the page. */
export function watchVideoSites(element: Element, show: () => void): void {
  const stop = watch(playerSites, () => (element.isConnected ? show() : stop()))
  show()
  void sitesRead()
}

export function registerVideoWork(target: Window = window): void {
  target.prksIsVideoWork = isVideoWork
  target.prksWatchVideoSites = watchVideoSites
}
