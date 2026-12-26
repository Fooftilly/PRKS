import { createVNode, ref, type Ref } from 'vue'
import {
  dismissRouteSurface,
  presentRouteSurface,
  registerEarlyRoutePresenter,
  registerRouteWindowBridge,
  resetRouteSurfaceForTests,
  type RouteSurfaceOwner,
} from '../../route-surface/lifecycle'
import SearchRoute from './SearchRoute.vue'
import { browserSearchIntents, type SearchIntentOwner } from './intents'
import { acceptSearchRequest, acceptSearchSource, buildSearchRouteProjection } from './projection'
import type { SearchRouteInstance } from './route'

type SearchOwner = RouteSurfaceOwner & SearchIntentOwner & {
  __prksRetainSearchSurface?: boolean
  __prksSearchRefreshing?: Ref<boolean>
}

// Only an accepted paint clears the pending state. Re-arm on beginRoute
// so a second refresh or a navigation can still tear down this pane.
function searchRefreshState(owner: SearchOwner): Ref<boolean> {
  if (owner.__prksSearchRefreshing) {
    owner.__prksSearchRefreshing.value = false
    return owner.__prksSearchRefreshing
  }
  const refreshing = ref(false)
  if (typeof owner.registerCleanup !== 'function') return refreshing
  owner.__prksSearchRefreshing = refreshing
  function cleanup(): void {
    if (owner.__prksRetainSearchSurface) {
      refreshing.value = true
      owner.registerCleanup?.(cleanup)
      return
    }
    delete owner.__prksSearchRefreshing
    dismissRouteSurface(owner)
  }
  owner.registerCleanup(cleanup)
  return refreshing
}

export interface SearchPresentInput {
  owner: SearchOwner
  host: HTMLElement
  /** Route params as parsed by the route model's `parseRoute`. */
  request: unknown
  canonicalHash?: string
  /** Already-effective rows from `prksEffectiveSearchResults`. */
  rows: unknown
  /** The Folders with the Tag of a tag search, already effective. */
  folders?: unknown
  /** The read failure `prksEffectiveSearchResults` reported, when there was one. */
  error?: unknown
  generation?: number
  shell?: boolean
}

const SEARCH_FEATURE = 'search'

function isSearchEarlyRequest(
  value: unknown,
): value is Omit<SearchPresentInput, 'host'> & { feature: typeof SEARCH_FEATURE } {
  if (!value || typeof value !== 'object') return false
  const record = value as Partial<SearchPresentInput> & { feature?: unknown }
  return record.feature === SEARCH_FEATURE && !!record.owner && 'rows' in record
}

/**
 * Paint one owner's Search surface. The coordinator runs `fetchSearch`,
 * hydrates pending Work state, and applies `prksEffectiveWorksSync` before
 * this is called. Vue does not fetch, read the durable queue, or cache results.
 */
export function presentSearch(input: SearchPresentInput): void {
  if (!input || !input.owner || typeof input.owner !== 'object') return
  const request = acceptSearchRequest(input.request)
  const canonicalHash = input.canonicalHash || '#/search'
  const { rows, folders, error } = input
  const owner = input.owner
  const route: Omit<SearchRouteInstance, 'generation'> & { generation?: number } = {
    name: 'search',
    canonicalHash,
    params: request,
    ownsMainShell: input.shell !== false,
    generation: input.generation,
  }
  presentRouteSurface({
    armBeginRouteCleanup: false,
    owner,
    host: input.host,
    route,
    render: (generation) =>
      createVNode(SearchRoute, {
        refreshing: searchRefreshState(owner),
        projection: buildSearchRouteProjection({ request: input.request, canonicalHash, rows, folders, error, generation }),
        intents: browserSearchIntents(owner, generation, canonicalHash, acceptSearchSource(input.request)),
      }),
  })
}

export function resetSearchSessionForTests(): void {
  resetRouteSurfaceForTests()
}

export function registerSearchBridge(target: Window = window): void {
  registerRouteWindowBridge(target)
  registerEarlyRoutePresenter(
    SEARCH_FEATURE,
    (request, host) => {
      if (!isSearchEarlyRequest(request)) return false
      const { owner, request: params, canonicalHash, rows, folders, error, generation, shell } = request
      presentSearch({ owner, host, request: params, canonicalHash, rows, folders, error, generation, shell })
      return true
    },
    target,
  )
}
