import type { PrksRouteInstanceBase } from '../../route-surface/route-instance'
import type { SearchRequest } from './types'

export interface SearchRouteInstance extends PrksRouteInstanceBase {
  readonly name: 'search'
  readonly params: SearchRequest
}
