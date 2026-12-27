import { h } from 'vue'
import PrksPageState from '../components/PrksPageState.vue'
import { presentRouteSurface, registerEarlyRoutePresenter, type RouteSurfaceOwner } from './lifecycle'
import type { PrksRouteInstanceBase } from './route-instance'

export interface PageStateRouteInstance extends PrksRouteInstanceBase {
  /** The page itself is not mounted, whichever it is. */
  readonly name: 'unknown'
  readonly params: Record<string, never>
}

interface PageStateRequest {
  owner: RouteSurfaceOwner
  state: InstanceType<typeof PrksPageState>['$props']
  generation?: number
  shell?: boolean
}

function isRequest(value: unknown): value is PageStateRequest {
  const request = value as Partial<PageStateRequest> | null
  return !!request?.owner && !!request.state && typeof request.state === 'object'
}

/** The coordinator shows one page state for every route that it cannot read. */
export function registerPageStatePresenter(target: Window = window): void {
  registerEarlyRoutePresenter(
    'page-state',
    (request, host) => isRequest(request) && presentRouteSurface({
      owner: request.owner,
      host,
      route: {
        name: 'unknown',
        canonicalHash: '',
        params: {},
        ownsMainShell: request.shell !== false,
        generation: request.generation,
      },
      render: () => h(PrksPageState, request.state),
    }),
    target,
  )
}
