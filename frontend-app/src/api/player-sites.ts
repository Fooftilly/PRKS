/** Typed client for `/api/player-sites` (#2367). The PRKS server asks a site for its player; the page never does. */
import type { AddedSite } from '../domain/player-sites'
import type { PlayerSiteCheck, PlayerSites as Answer } from './generated/openapi'
import { PrksApiError, prksApiRequest } from './http'

export interface PlayerSites {
  /** The known sites that are switched off. */
  readonly off: readonly string[]
  readonly added: readonly AddedSite[]
}

const PATH = '/api/player-sites'

function sitesOf(value: unknown): PlayerSites {
  const answer = value as Partial<Answer> | null
  if (!answer || !Array.isArray(answer.off) || !Array.isArray(answer.added)) {
    throw new PrksApiError('PRKS answered about the video sites in a form it cannot read.', 200, 'invalid_response')
  }
  return {
    off: answer.off,
    added: answer.added.map((site) => ({
      id: site.id, host: site.host, playerHost: site.player_host, pageForms: site.page_forms, peertube: site.peertube,
      ownNetwork: site.own_network, enabled: site.enabled,
    })),
  }
}

export const listPlayerSites = async (): Promise<PlayerSites> => sitesOf(await prksApiRequest(PATH))

/** Asks the site of a video for its player. Nothing is stored. */
export async function checkPlayerSite(url: string, ownNetwork: boolean, signal?: AbortSignal): Promise<PlayerSiteCheck> {
  const answer = await prksApiRequest(`${PATH}/check`, {
    method: 'POST', body: JSON.stringify({ url, own_network: ownNetwork }), signal,
  }) as Partial<PlayerSiteCheck> | null
  if (typeof answer?.host !== 'string' || typeof answer.player_host !== 'string' || typeof answer.player !== 'string') {
    throw new PrksApiError('PRKS answered about the site in a form it cannot read.', 200, 'invalid_response')
  }
  return answer as PlayerSiteCheck
}

export const allowPlayerSite = async (url: string, ownNetwork: boolean, playerHost: string): Promise<PlayerSites> =>
  sitesOf(await prksApiRequest(PATH, {
    method: 'POST', body: JSON.stringify({ url, own_network: ownNetwork, player_host: playerHost }),
  }))

export const switchPlayerSite = async (id: string, enabled: boolean): Promise<PlayerSites> =>
  sitesOf(await prksApiRequest(`${PATH}/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ enabled }) }))

export async function removePlayerSite(id: string): Promise<void> {
  await prksApiRequest(`${PATH}/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

/** The page of PRKS that shows a player that is not allowed yet. */
export const testPlayer = (player: string): string => `${PATH}/test-frame?${new URLSearchParams({ player }).toString()}`
